import type { ProviderResult } from '../../contracts/provider';
import { isProviderMessageId } from '../../internal/attempt-codecs';
import { httpsFailure, type HttpsReply } from '../https';
import { decimalMilliseconds, retryAfter } from '../retry-after';
import type { SesSigningCredentials } from './credentials';

// Definitive SendEmail errors and the two authorization denials in the SES v2 Common Error Types.
const REJECTIONS = new Map([
  ['AccountSuspendedException', 400],
  ['BadRequestException', 400],
  ['LimitExceededException', 400],
  ['MailFromDomainNotVerifiedException', 400],
  ['MessageRejected', 400],
  ['NotFoundException', 404],
  ['SendingPausedException', 400],
  ['AccessDeniedException', 403],
  ['NotAuthorized', 401],
]);
const JSON_MEDIA_TYPE = /^application\/json(?:[ \t]*;[ \t]*charset[ \t]*=[ \t]*(?:utf-8|"utf-8"))?$/i;
const utf8 = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });
const uncertain = () => httpsFailure('http', 'transport_uncertain');

function readDocument(body: Buffer): Record<string, unknown> | undefined {
  try {
    const text = utf8.decode(body);
    const doc: unknown = JSON.parse(text);
    if (doc === null || typeof doc !== 'object' || Array.isArray(doc)) return;

    // JSON.parse accepts duplicate keys. Scan the already-valid tokens for duplicate top-level
    // properties (including escaped spellings) before treating any member as evidence.
    const seen = new Set<string>();
    let depth = 0;
    let previous = '';
    for (const [token] of text.matchAll(/"(?:\\.|[^"\\])*"|[[\]{}:]/g)) {
      if (token === '{' || token === '[') depth++;
      if (token === '}' || token === ']') depth--;
      if (token === ':' && depth === 1) {
        const property = JSON.parse(previous) as string;
        if (seen.has(property)) return;
        seen.add(property);
      }
      previous = token;
    }
    return doc as Record<string, unknown>;
  } catch {
    return;
  }
}

function awsErrorName(value: unknown): string | undefined {
  if (typeof value !== 'string' || value.includes(',')) return;
  // AWS restJson1 permits a Smithy namespace prefix and a diagnostic suffix after a colon.
  const [tag = ''] = value.split(':', 1);
  return /^(?:[A-Za-z_]\w*(?:\.[A-Za-z_]\w*)*#)?(?<code>[A-Za-z_]\w*)$/.exec(tag)?.groups?.code;
}

function readThrottle({ fields, receivedAt }: HttpsReply): ProviderResult {
  const after = fields.get('retry-after');
  const aws = fields.get('x-amz-retry-after');
  if (after === null || aws === null) return uncertain();
  const hint = retryAfter(after, receivedAt);
  const awsDelay = decimalMilliseconds(aws, 1);
  // An invalid supplied floor never becomes permission to retry sooner using the other field.
  if ((after !== undefined && !hint) || (aws !== undefined && awsDelay === undefined)) return uncertain();
  const later = awsDelay === undefined ? hint : { ...hint, delayMs: Math.max(hint?.delayMs ?? 0, awsDelay) };
  return {
    outcome: 'rejected',
    retry: 'safe_transient',
    stage: 'http',
    reason: 'ses_throttled',
    ...(later ? { retryHint: later } : {}),
  };
}

export function sesResult(reply: HttpsReply, credentials: SesSigningCredentials, signature: string): ProviderResult {
  const { statusCode: status, fields, body, requestWritten } = reply;
  const contentType = fields.get('content-type');
  if (
    !requestWritten ||
    !body ||
    (status !== 200 && (status < 400 || status >= 500)) ||
    (contentType !== undefined && (contentType === null || !JSON_MEDIA_TYPE.test(contentType)))
  ) {
    return uncertain();
  }
  const doc = body.length ? readDocument(body) : {};
  if (!doc) return uncertain();
  const errorHeader = fields.get('x-amzn-errortype');
  const codeKeys = Object.keys(doc).filter((key) => key.toLowerCase() === 'code');
  const typeInBody = Object.hasOwn(doc, '__type');
  if (status === 200) {
    const id = doc.MessageId;
    if (
      errorHeader !== undefined ||
      codeKeys.length ||
      typeInBody ||
      !isProviderMessageId(id) ||
      [credentials.accessKeyId, credentials.secretAccessKey, credentials.sessionToken, signature].some(
        (value) => value !== undefined && id.includes(value),
      )
    ) {
      return uncertain();
    }
    return { outcome: 'accepted', retry: 'never', stage: 'http', reason: 'ses_accepted', providerMessageId: id };
  }
  if (codeKeys.length > 1 || Object.hasOwn(doc, 'MessageId')) return uncertain();
  const codes = [
    ...(errorHeader === undefined ? [] : [errorHeader]),
    ...codeKeys.map((key) => doc[key]),
    ...(typeInBody ? [doc.__type] : []),
  ].map(awsErrorName);
  const code = codes[0];
  if (!code || codes.some((other) => other !== code)) return uncertain();
  if ((status === 429 && code === 'TooManyRequestsException') || (status === 400 && code === 'ThrottlingException')) {
    return readThrottle(reply);
  }
  if (REJECTIONS.get(code) === status) {
    return { outcome: 'rejected', retry: 'never', stage: 'http', reason: 'ses_rejected' };
  }
  return uncertain();
}
