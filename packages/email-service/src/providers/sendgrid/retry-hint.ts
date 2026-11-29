import type { ThrottleHint } from '../../contracts/provider';
import { decimalMilliseconds, retryAfter } from '../retry-after';

/** Keep both relative and absolute floors so the store can apply the later one at finalization. */
export function retryHint(after: string | undefined, reset: string | undefined, now: number): ThrottleHint | undefined {
  const hint = retryAfter(after, now);
  const resetMs = decimalMilliseconds(reset, 1_000);
  if (resetMs === undefined) return hint;
  return { ...hint, notBefore: Math.max(hint?.notBefore ?? 0, resetMs) };
}
