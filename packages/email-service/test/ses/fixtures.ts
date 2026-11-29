import { createHash, randomUUID } from 'node:crypto';
import type { ServerOptions } from 'node:https';
import type { ProviderSubmission, SesSnapshot } from '../../src';
import { SES_REQUEST_MAX_BYTES } from '../../src/constants';
import type { SesProviderOptions } from '../../src/ses';
import { fixedResponse, listenHttps, type CapturedPost } from '../conformance/https-fixture';
import { createSmtpTlsFixture } from '../smtp/tls-fixture';

export const SES_REGION = 'us-west-2';
export const SES_HOST = 'email.us-west-2.amazonaws.com';
export const SES_PATH = '/v2/email/outbound-emails';
export const SES_IDENTITY = {
  accessKeyId: 'AKIASYNTHETICSES0001',
  secretAccessKey: 'SesFixturePrivateSigningSecret00001',
  sessionToken: 'SesFixturePrivateSessionToken00001',
};
export const SES_OPTIONS = {
  key: 'transactional-ses',
  region: SES_REGION,
  credentials: SES_IDENTITY,
} satisfies SesProviderOptions;

export function createSesTlsFixture() {
  return createSmtpTlsFixture(SES_HOST);
}

/** Real TLS server with the production hostname. Use traceLoopback with the returned port and the fixture CA. */
export function openSesLoopback(
  tls: ReturnType<typeof createSesTlsFixture>,
  onPost?: (post: CapturedPost) => void,
  options: ServerOptions = {},
) {
  return listenHttps({ ...tls.server, ...options }, SES_REQUEST_MAX_BYTES, onPost);
}

export function sesResponse(status: number, body: unknown, headers: readonly string[] = []) {
  return fixedResponse(status, ['Content-Type: application/json', ...headers], JSON.stringify(body));
}

export function sesAttachment(bytes: Uint8Array, filename = 'packet.bin', contentType = 'application/octet-stream') {
  return {
    bytes,
    ref: {
      resolverKey: 'fixture',
      id: randomUUID(),
      version: 'v1',
      filename,
      contentType,
      byteLength: bytes.length,
      sha256: createHash('sha256').update(bytes).digest('hex'),
    },
  };
}

export function sesSubmission(
  fields: Partial<SesSnapshot> = {},
  attachments: ProviderSubmission<SesSnapshot>['attachments'] = [],
): ProviderSubmission<SesSnapshot> {
  return {
    jobId: randomUUID(),
    attemptId: randomUUID(),
    snapshot: {
      version: 1,
      kind: 'ses',
      provider: { kind: 'ses', key: SES_OPTIONS.key, mode: 'live' },
      template: { key: 'fixture', revision: 'v1' },
      envelope: { from: { address: 'From@Example.INVALID' }, to: [{ address: 'To@Example.INVALID' }], cc: [], bcc: [] },
      preparedAt: 10_000,
      expiresAt: 20_000,
      priority: 0,
      attachments: attachments.map(({ ref }) => ref),
      correlation: { trace: 'not-sent-to-provider' },
      subject: ' Fixture 🌱 ',
      html: '<p lang="fr">Été {{literal}} — 📬</p>\r\n',
      ...fields,
    },
    attachments,
  };
}
