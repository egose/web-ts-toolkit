import { types } from 'node:util';
import { invalid } from '../../internal/validation';

export type SesSigningCredentials = { accessKeyId: string; secretAccessKey: string; sessionToken?: string };
export type SesIdentity = { credentials: SesSigningCredentials; expiresAt?: number };

function field(identity: object, key: string): unknown {
  const property = Object.getOwnPropertyDescriptor(identity, key);
  if (!property) return;
  if (!Object.hasOwn(property, 'value')) invalid('invalid_config');
  return property.value;
}

function credentialText(value: unknown, limit: number): string {
  if (typeof value !== 'string' || value.length > limit || !/^[!-~]+$/.test(value)) invalid('invalid_config');
  return value;
}

/** Capture signing material only; SDK attribution, account metadata and host data do not travel with it. */
export function readSesIdentity(value: unknown): SesIdentity {
  if (typeof value !== 'object' || value === null || types.isProxy(value)) invalid('invalid_config');
  const accessKeyId = credentialText(field(value, 'accessKeyId'), 128);
  if (!/^[A-Za-z0-9]+$/.test(accessKeyId)) invalid('invalid_config');
  const secretAccessKey = credentialText(field(value, 'secretAccessKey'), 1_024);
  const token = field(value, 'sessionToken');
  const expires = field(value, 'expiration');
  const credentials = {
    accessKeyId,
    secretAccessKey,
    ...(token === undefined ? {} : { sessionToken: credentialText(token, 32 * 1_024) }),
  };
  if (expires === undefined) return { credentials };
  if (!types.isDate(expires)) invalid('invalid_config');
  const expiresAt = Date.prototype.getTime.call(expires);
  if (!Number.isFinite(expiresAt)) invalid('invalid_config');
  return { credentials, expiresAt };
}
