import type { ProviderResult, SendGridSnapshot } from '../../contracts/provider';
import { isProviderMessageId } from '../../internal/attempt-codecs';
import { httpsFailure, type HttpsReply } from '../https';
import { retryHint } from './retry-hint';

const REJECTIONS = new Set([400, 401, 403, 404, 405, 413]);

export function sendGridResult(
  { statusCode, fields, receivedAt, requestWritten }: HttpsReply,
  mode: SendGridSnapshot['provider']['mode'],
  apiKey: string,
): ProviderResult {
  const stage = 'http';
  if (statusCode === 202 && mode === 'live' && requestWritten) {
    const id = fields.get('x-message-id');
    return {
      outcome: 'accepted',
      retry: 'never',
      stage,
      reason: 'sendgrid_accepted',
      // An opaque provider ID is optional; do not expose an echoed credential, even with a prefix/suffix.
      ...(isProviderMessageId(id) && !id.includes(apiKey) ? { providerMessageId: id } : {}),
    };
  }
  if (statusCode === 200 && mode === 'sandbox' && requestWritten) {
    return { outcome: 'validated', retry: 'never', stage, reason: 'sendgrid_validated' };
  }
  if (statusCode === 429) {
    const after = fields.get('retry-after');
    const reset = fields.get('x-ratelimit-reset');
    if (after === null || reset === null) return httpsFailure(stage, 'transport_uncertain');
    const hint = retryHint(after, reset, receivedAt);
    return {
      outcome: 'rejected',
      retry: 'safe_transient',
      stage,
      reason: 'sendgrid_throttled',
      ...(hint ? { retryHint: hint } : {}),
    };
  }
  if (REJECTIONS.has(statusCode)) return { outcome: 'rejected', retry: 'never', stage, reason: 'sendgrid_rejected' };
  return httpsFailure(stage, 'transport_uncertain');
}
