import type { SESv2ClientConfig } from '@aws-sdk/client-sesv2';
import type { EmailProvider, SesSnapshot } from './contracts/provider';
import { createSesProfile } from './providers/ses/profile';

/** Worker configuration for regional Amazon SES API v2 `SendEmail`. */
export type SesProviderOptions = {
  key: string;
  /** An explicit SES API region such as `us-west-2`. */
  region: string;
  /** An explicit identity or SDK credential provider. The adapter calls the provider during `submit`. */
  credentials: NonNullable<SESv2ClientConfig['credentials']>;
};

/**
 * Create a live Amazon SES v2 profile for frozen HTML with optional plain text.
 * Import from `@web-ts-toolkit/email-service/ses` with `@aws-sdk/client-sesv2` installed.
 * Construction and `prepare` perform no I/O. `submit` permits at most one verified regional HTTPS POST
 * within the call budget, including explicit credential resolution and signing. It has no SDK retries or redirects.
 * Each profile allows 16 submissions in flight, including timed-out or aborted work whose
 * credential or SDK promise is still pending. A saturated profile reports `not_transmitted` without starting I/O.
 *
 * `ses_accepted` means SES returned a bounded message ID for submission; it is not inbox delivery.
 * Only a confirmed `ses_throttled` with unambiguous retry floors or a proven transient
 * `not_transmitted` permits a queue retry. `ses_rejected` and `provider_configuration` are terminal.
 * Incomplete or unrecognized evidence, aborts and deadlines yield `unknown` and no automatic retry.
 */
export function createSesProvider(options: SesProviderOptions): EmailProvider<SesSnapshot> {
  return createSesProfile(options);
}
