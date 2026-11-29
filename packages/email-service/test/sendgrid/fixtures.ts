import { createHash, randomUUID } from 'node:crypto';
import type { ServerOptions } from 'node:https';
import type { ProviderSubmission, SendGridSnapshot } from '../../src';
import { SENDGRID_REQUEST_MAX_BYTES } from '../../src/constants';
import type { SendGridProviderOptions } from '../../src/sendgrid';
import { listenHttps, type CapturedPost } from '../conformance/https-fixture';

export { call, fixedResponse, listen, responseHead, traceLoopback } from '../conformance/https-fixture';

export const PROFILE = { key: 'transactional', apiKey: 'synthetic-mail-token' } satisfies SendGridProviderOptions;
export const TEMPLATE_ID = 'd-0123456789abcdeffedcba9876543210';

export function attachment(bytes: Uint8Array, filename = 'packet.bin', contentType = 'application/octet-stream') {
  return {
    bytes,
    ref: {
      resolverKey: 'test',
      id: filename === 'packet.bin' ? 'packet' : 'note',
      version: 'v1',
      filename,
      contentType,
      byteLength: bytes.length,
      sha256: createHash('sha256').update(bytes).digest('hex'),
    },
  };
}

type HostedSnapshot = Exclude<SendGridSnapshot, { contentKind: 'html' }>;
type HtmlSnapshot = Extract<SendGridSnapshot, { contentKind: 'html' }>;

function submissionBase(attachments: ProviderSubmission<SendGridSnapshot>['attachments']) {
  return {
    jobId: randomUUID(),
    attemptId: randomUUID(),
    snapshot: {
      version: 1,
      kind: 'sendgrid',
      provider: { kind: 'sendgrid', key: PROFILE.key, mode: 'live' },
      template: { key: 'fixture', revision: 'v1' },
      envelope: {
        from: { address: 'From@Example.INVALID' },
        to: [{ address: 'To@Example.INVALID' }],
        cc: [],
        bcc: [],
      },
      preparedAt: 10_000,
      expiresAt: 20_000,
      priority: 0,
      attachments: attachments.map(({ ref }) => ref),
      correlation: { trace: 'not-sent-to-provider' },
    } as const,
    attachments,
  };
}

export function submission(
  settings: Partial<HostedSnapshot> = {},
  attachments: ProviderSubmission<HostedSnapshot>['attachments'] = [],
): ProviderSubmission<HostedSnapshot> {
  const input = submissionBase(attachments);
  return {
    ...input,
    snapshot: { ...input.snapshot, templateId: TEMPLATE_ID, data: { name: 'Example' }, ...settings },
  };
}

export function htmlSubmission(
  settings: Pick<HtmlSnapshot, 'subject' | 'html'> & Partial<HtmlSnapshot>,
  attachments: ProviderSubmission<HtmlSnapshot>['attachments'] = [],
): ProviderSubmission<HtmlSnapshot> {
  const input = submissionBase(attachments);
  return { ...input, snapshot: { ...input.snapshot, ...settings, contentKind: 'html' } };
}

export function openLoopbackHttps(options: ServerOptions, onPost?: (post: CapturedPost) => void) {
  return listenHttps(options, SENDGRID_REQUEST_MAX_BYTES, onPost);
}
