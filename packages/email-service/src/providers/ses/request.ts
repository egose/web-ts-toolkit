import { createHash } from 'node:crypto';
import type { SESv2ClientConfig } from '@aws-sdk/client-sesv2';
import { SES_REQUEST_MAX_BYTES } from '../../constants';
import { invalid } from '../../internal/validation';
import type { SesSigningCredentials } from './credentials';

const PATH = '/v2/email/outbound-emails';
const PARTITION_SUFFIXES = [
  ['cn-', 'amazonaws.com.cn'],
  ['eusc-de-', 'amazonaws.eu'],
  ['us-iso-', 'c2s.ic.gov'],
  ['us-isob-', 'sc2s.sgov.gov'],
  ['eu-isoe-', 'cloud.adc-e.uk'],
  ['us-isof-', 'csp.hci.ic.gov'],
] as const;
const REQUIRED_SIGNED_HEADERS = ['content-length', 'content-type', 'host', 'x-amz-content-sha256', 'x-amz-date'];
const SDK_SIGNED_HEADERS = ['amz-sdk-invocation-id', 'amz-sdk-request'];
const SIGNATURE =
  /^AWS4-HMAC-SHA256 Credential=(?<id>[A-Za-z0-9]+)\/(?<scope>[^ ,]+), SignedHeaders=(?<headers>[a-z0-9;-]+), Signature=(?<digest>[a-f0-9]{64})$/;

export type SesRoute = { region: string; hostname: string };
export type SesRequestHandler = Extract<SESv2ClientConfig['requestHandler'], { handle: unknown }>;
type WireRequest = Parameters<SesRequestHandler['handle']>[0];

export function readSesRoute(region: unknown): SesRoute {
  if (
    typeof region !== 'string' ||
    region.length > 63 ||
    !/^(?:af|ap|ca|cn|eu|eusc|il|me|mx|sa|us)(?:-[a-z]+)+-[1-9]\d*$/.test(region)
  ) {
    invalid('invalid_config');
  }
  // Independently constrain the SDK's chosen host to the standard regional SES endpoint.
  const suffix = PARTITION_SUFFIXES.find(([prefix]) => region.startsWith(prefix))?.[1] ?? 'amazonaws.com';
  return { region, hostname: `email.${region}.${suffix}` };
}

/** The only request that may reach native DNS/TLS. Carry the SDK's signed bytes and headers unchanged. */
export function readSignedSesPost(wire: WireRequest, route: SesRoute, credentials: SesSigningCredentials) {
  const { hostname, region } = route;
  if (
    wire.protocol !== 'https:' ||
    wire.hostname !== hostname ||
    (wire.port !== undefined && wire.port !== 443) ||
    wire.method !== 'POST' ||
    wire.path !== PATH ||
    (wire.query && Object.keys(wire.query).length) ||
    wire.username !== undefined ||
    wire.password !== undefined ||
    wire.fragment !== undefined
  ) {
    return;
  }
  // The pinned SDK's JSON serializer emits a Uint8Array subclass. A string can also be signed as UTF-8.
  const payload: unknown = wire.body;
  if (typeof payload !== 'string' && !(payload instanceof Uint8Array)) return;
  const length = typeof payload === 'string' ? Buffer.byteLength(payload) : payload.byteLength;
  if (!length || length > SES_REQUEST_MAX_BYTES) return;
  const body = typeof payload === 'string' ? Buffer.from(payload) : payload;
  const authorization: unknown = wire.headers.authorization;
  const date: unknown = wire.headers['x-amz-date'];
  if (typeof authorization !== 'string' || typeof date !== 'string') return;
  const signature = SIGNATURE.exec(authorization)?.groups;
  if (
    !signature ||
    !/^\d{8}T\d{6}Z$/.test(date) ||
    signature.id !== credentials.accessKeyId ||
    signature.scope !== `${date.slice(0, 8)}/${region}/ses/aws4_request` ||
    wire.headers.host !== hostname ||
    wire.headers['content-length'] !== String(body.byteLength) ||
    wire.headers['content-type'] !== 'application/json' ||
    wire.headers['x-amz-security-token'] !== credentials.sessionToken ||
    wire.headers['x-amz-content-sha256'] !== createHash('sha256').update(body).digest('hex')
  ) {
    return;
  }
  const signedHeaders = signature.headers!.split(';');
  const signed = new Set(signedHeaders);
  const required = credentials.sessionToken
    ? [...REQUIRED_SIGNED_HEADERS, 'x-amz-security-token']
    : REQUIRED_SIGNED_HEADERS;
  if (signed.size !== signedHeaders.length || !required.every((name) => signed.has(name))) return;

  // A native allowlist keeps ambient trace, baggage, proxy and account headers off the wire.
  const headers: Record<string, string> = {
    authorization,
    'accept-encoding': 'identity',
    connection: 'close',
  };
  for (const name of signed) {
    const value: unknown = wire.headers[name];
    if (typeof value !== 'string' || !value || (!required.includes(name) && !SDK_SIGNED_HEADERS.includes(name))) return;
    headers[name] = value;
  }
  return { request: { hostname, path: PATH, headers, body, collectBody: true as const }, signature: signature.digest! };
}
