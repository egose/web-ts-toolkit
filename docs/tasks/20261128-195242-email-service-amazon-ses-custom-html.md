# Email Service: Send custom HTML through Amazon SES

Created: `2026-11-28T19:52:42-07:00` · Status: **implemented and verified locally**.

## Outcome and feasibility

Let applications send a final subject, HTML body and optional plain-text alternative through Amazon Simple Email
Service (SES) using the existing registry, admission, outbox, worker and admin APIs in
`@web-ts-toolkit/email-service`. SMTP and both [SendGrid variants](20261128-161449-email-service-sendgrid-custom-html.md)
keep their existing behavior. SES is the provider addition in place of the
[deferred ACS Email task](20261128-192854-email-service-azure-communication-email-custom-html.md).

**Service status (2026-11-28):** Amazon SES is not listed in AWS’s
[sunset](https://docs.aws.amazon.com/general/latest/gr/sunset_services.html) or
[maintenance](https://docs.aws.amazon.com/general/latest/gr/maintenance_services.html) notices reviewed for this plan.
AWS [announced six new SES regions](https://aws.amazon.com/about-aws/whats-new/2026/11/amazon-simple-email-service-new-aws-regions/)
on November 6, 2026. The shutdown notice for [Amazon WorkMail](https://docs.aws.amazon.com/workmail/latest/adminguide/workmail-end-of-support.html)
and [end of support for AWS SDK for JavaScript v2](https://aws.amazon.com/blogs/developer/announcing-end-of-support-for-aws-sdk-for-javascript-v2/)
are separate from SES. Use **SES API v2** through **AWS SDK for JavaScript v3** (`@aws-sdk/client-sesv2`).

[SES v2 `SendEmail`](https://docs.aws.amazon.com/ses/latest/APIReference-V2/API_SendEmail.html) accepts
`Content.Simple.Body.Html`, optional `Text`, and regular attachments on `POST /v2/email/outbound-emails`.
`200` returns a `MessageId` for provider acceptance; it is not a delivery receipt. `SendEmail` has no client
idempotency token or operation to poll after a lost acknowledgement. AWS warns that a
[server error or timeout can follow acceptance](https://docs.aws.amazon.com/ses/latest/dg/troubleshoot-error-messages.html),
so the adapter must not retry an uncertain submission.

The existing [SMTP profile](../../packages/email-service/README.md#configure-an-smtp-profile) can already pass
HTML to a supported [SES SMTP endpoint](https://docs.aws.amazon.com/ses/latest/dg/send-email-smtp.html) using a
local template, TLS and SES SMTP credentials. The new profile is for applications that want SES over HTTPS
with IAM credentials and the API’s submission evidence.

## Public contract

- Root named exports: `defineSesHtmlTemplate<I>`, `SesHtmlTemplate<I>`, `SesHtmlPreparedFields` and `SesSnapshot`.
  A definition has `kind: 'ses-html'`; its synchronous `parseInput` determines command input, and `prepare`
  returns the final content and delivery fields synchronously or asynchronously.
- `@web-ts-toolkit/email-service/ses` exports `createSesProvider({ key, region, credentials })` and
  `SesProviderOptions`. `region` is an explicit [SES API region](https://docs.aws.amazon.com/general/latest/gr/ses.html#ses_region).
  Accept an explicit AWS credential identity or SDK credential provider, preferably backed by a workload IAM
  role. Keep configuration in the worker. Producers and relays need no AWS SDK, credentials or region lookup.
- Persist a disjoint V1 `kind: 'ses'` snapshot with `subject`, `html`, optional `text`, and a matching
  `{ kind: 'ses', key, mode: 'live' }` ref. SES has only one content format here, so no `contentKind` is needed.
  There are no hosted-template fields (`values`, `parseData`, `templateId`, `data`) or SES SDK options in the
  stored message. Preserve the body exactly; rendering and escaping app data are the caller’s responsibility.
- A worker needs [IAM `ses:SendEmail` permission](https://docs.aws.amazon.com/ses/latest/dg/control-user-access.html)
  on the sending identity and a [verified sender address or domain](https://docs.aws.amazon.com/ses/latest/dg/creating-identities.html)
  in the selected region. AWS’s [sandbox](https://docs.aws.amazon.com/ses/latest/dg/request-production-access.html)
  restricts real sends to verified recipients or the mailbox simulator under regional quotas. Request
  production access in the sending region for unverified external recipients. There is no SendGrid-style
  `sandbox` profile or `validated` result for SES.

Producer-side staging example, without contacting AWS or a queue:

```typescript
import { createEmailTemplateRegistry, defineSesHtmlTemplate } from '@web-ts-toolkit/email-service';

const receipt = defineSesHtmlTemplate({
  kind: 'ses-html',
  revision: 'v1',
  defaults: { from: { address: 'billing@example.invalid' } }, // Use a verified SES sender in production.
  parseInput(input) {
    if (typeof input !== 'number' || !Number.isSafeInteger(input) || input < 1) throw new Error('Expected order ID');
    return input;
  },
  prepare(orderId) {
    return {
      to: [{ address: 'buyer@example.invalid' }],
      subject: `Receipt for order ${orderId}`,
      html: `<p>Payment received for order <strong>${orderId}</strong>.</p>`,
      text: `Payment received for order ${orderId}.`,
    };
  },
});

const registry = createEmailTemplateRegistry({ receipt });
const staged = await registry.prepare('billing', {
  templateKey: 'receipt',
  input: 42,
  intent: { orderId: 42 },
  key: { kind: 'single', idempotencyKey: 'receipt-42' },
  provider: { kind: 'ses', key: 'transactional-ses', mode: 'live' },
});
```

<!-- prettier-ignore -->
| Frozen input | SES request |
| --- | --- |
| From address | `FromEmailAddress`. Use address-only mailboxes in the first version; reject display names rather than silently dropping them or introducing MIME name encoding. |
| To, Cc and Bcc | `Destination.ToAddresses`, `.CcAddresses` and `.BccAddresses`, preserving groups and order. Require at least one recipient across the three groups and omit empty groups. |
| Optional Reply-To | A single address in `ReplyToAddresses`. |
| Subject, HTML, optional text | `Content.Simple.Subject` and `Content.Simple.Body.Html`/`.Text` with `Data` and `Charset: 'UTF-8'`. Omit `Text` when not supplied. |
| Verified attachments | `Content.Simple.Attachments` with `FileName`, `ContentType`, `RawContent` bytes, `ContentDisposition: 'ATTACHMENT'`, and `ContentTransferEncoding: 'BASE64'`. The SDK encodes `RawContent` in the JSON once; `ContentTransferEncoding` tells SES how to construct the MIME part. |
| Worker attempt UUID | A fixed `email-service-attempt-id` entry in `EmailTags` for optional operator correlation via [SES event publishing](https://docs.aws.amazon.com/ses/latest/dg/monitor-using-event-publishing.html). The tag is not a deduplication token. Do not send host correlation fields or business identifiers. |

Reuse the [package limits](../../packages/email-service/src/constants.ts): nonblank header-safe subject (512 UTF-8
bytes), nonempty HTML (512 KiB), optional nonempty text (256 KiB), 1 MiB canonical snapshot, 50 total recipients,
and five attachments of at most 2 MiB each and 5 MiB total. Check the actual encoded API request before network
dispatch using an 8 MiB package cap. AWS’s [40 MB SES v2 message limit](https://docs.aws.amazon.com/ses/latest/dg/quotas.html#quotas-message)
applies to the message after Base64; it does not increase these package limits. Use the existing ASCII address
validator (Punycode for international domains) and document
[SES attachment requirements](https://docs.aws.amazon.com/ses/latest/dg/attachments.html), including filename
extensions and blocked types. The API remains authoritative about file types.

Scope this to regional `SendEmail` with Simple content. Hosted templates, raw MIME, inline attachments, bulk
provider sends, cross-account sending authorization, arbitrary tags/headers, event ingestion and automatic
failover are outside the task. An existing S3 attachment resolver can still supply verified bytes; the SES
profile does not depend on S3 or use the larger SMTP-only queue.

## Implementation tasks

### SESHTML-01 — Add typed preparation and reader support

**Status:** Complete. Typecheck and build passed, along with 335 unit tests and 93 SendGrid tests. The
legacy snapshot hashes and activity digests match their pre-SES values. Both built root entrypoints
stage SES HTML without importing an AWS SDK.

- Extend [`ProviderRef` and `EmailSnapshot`](../../packages/email-service/src/contracts/message.ts),
  [`ConfiguredEmailProvider` and `ProviderResult`](../../packages/email-service/src/contracts/provider.ts),
  and the [message](../../packages/email-service/src/internal/message-codecs.ts) and
  [attempt](../../packages/email-service/src/internal/attempt-codecs.ts) codecs. Extend the runtime result
  table with `ses_accepted`, `ses_throttled` and `ses_rejected` at stage `http`, using the outcomes below.
  Only `ses_accepted` carries a required, bounded `providerMessageId`. SES produces no SMTP Message-ID or
  per-recipient evidence. Enforce the result’s provider kind, phase and mode on worker and store reads.
- Add the [template types](../../packages/email-service/src/contracts/template.ts) and
  [registry definition](../../packages/email-service/src/templates/registry.ts). Reuse final HTML validation,
  callback capture and the existing scheduling, priority, attachment and correlation checks. Tighten the
  SES envelope types and runtime readers to address-only mailboxes (including From/Reply-To defaults).
  A wrong provider fails before host callbacks. Keep parsed input inference for helper definitions, raw registry
  definitions and widened `TemplateMap` consumers.
- Keep V1 and its hash inputs. The snapshot hash covers HTML and attachment refs. The
  [admission fingerprint](../../packages/email-service/src/internal/command-codecs.ts) keeps its original inputs,
  including the provider ref and business intent; neither concrete rendered bytes nor the attempt tag enters it.
  Preserve existing SMTP and SendGrid snapshot hashes, staged commands and attempt digests.
- **Acceptance:** Unit and type fixtures cover sync/async capture, HTML alone and with text, literal Unicode and
  braces, wrong provider refs or command input, empty or oversized content, invalid Unicode, absent versus `undefined`/`null` text,
  aggregate escaping bounds, rejected display names, only-Cc/Bcc, and SMTP-only bindings. Reject mixed hosted
  fields and send modes, invalid or cross-provider evidence, and malformed IDs or retry hints.

### SESHTML-02 — Build the one-shot SES v2 provider

**Status:** Complete. 88 SES TLS loopback tests, 93 SendGrid tests, 335 unit tests and the 46 existing
memory lifecycle tests passed. All 88 SES tests also passed on Node 24.0.0 with the pinned SDK
(`3.1167.0`) and, in an isolated consumer of the SES test sources, with `3.1179.0`. The SES lane verifies
SigV4 independently over the received bytes. Each profile holds at most 16 submissions, including
credential and SDK work that outlives its call budget.

- Use a private `SESv2Client` with package-owned transport. Tested optional peer floor:
  [`@aws-sdk/client-sesv2@3.1167.0`](https://registry.npmjs.org/@aws-sdk%2fclient-sesv2/3.1167.0),
  matching the repository’s S3 SDK release. Verify its Simple attachment serializer, endpoint/signing behavior
  and cancellation at that floor. Use standard retry mode and `maxAttempts: 1`
  ([AWS retry configuration](https://docs.aws.amazon.com/sdkref/latest/guide/feature-retry-behavior.html)).
  No caller-supplied client, middleware, endpoint, redirect or retry configuration. Ignore SDK endpoint
  overrides from environment/config and require verified TLS to the region’s SES API endpoint.
- Use [shared provider preflight](../../packages/email-service/src/internal/provider-preparation.ts) for
  exact ref matching and detached, hash-verified attachment bytes. Validate configuration and build the command
  without I/O. The [worker](../../packages/email-service/src/internal/worker-attempt.ts) must acknowledge durable
  handoff before calling `submit`. Treat the SDK’s signing and serialization as part of the same `ProviderCall`
  budget, and verify the signed path, method and actual byte cap at the native transport boundary.
- Reuse the one-dispatch pattern in the [S3 SDK transport](../../packages/email-service/src/attachments/s3/transport.ts)
  where useful. Bind each native dispatch to that attempt’s signal and remaining monotonic budget, with a hard
  one-request fence. A late SDK continuation or resolving credential promise must never open a connection after
  abort, deadline or settlement. Bound pending credential/SDK work and observe late rejections; do not leave a
  send-capable pipeline running or settle while a native send is still able to write. Close owned I/O on stop.
  Bound response headers/body (64 KiB total) and require complete, unambiguous HTTP framing before trusting
  status or classifying errors. Never log or persist raw AWS exceptions, request/response bodies or credentials.

<!-- prettier-ignore -->
| Evidence | Attempt outcome |
| --- | --- |
| Complete HTTPS `200` and a valid nonblank opaque `MessageId` | `ses_accepted` / `accepted` / `never`; store only the normalized `providerMessageId`. A missing, malformed, oversized or credential-reflecting ID is `unknown`. |
| Complete documented SES throttle (`429 TooManyRequestsException` or [`400 ThrottlingException`](https://docs.aws.amazon.com/ses/latest/APIReference-V2/CommonErrors.html)) | `ses_throttled` / `rejected` / `safe_transient`; the queue owns the retry. Preserve a valid unambiguous retry floor if supplied. |
| Complete, definitive rejection, e.g. `MessageRejected`, `BadRequestException`, `MailFromDomainNotVerifiedException`, `SendingPausedException`, `AccountSuspendedException`, or an allowlisted IAM denial | `ses_rejected` / `rejected` / `never`. Require the documented status/code pair. |
| Proven transient failure before sending any request bytes | Existing `not_transmitted` / `unsubmitted` / `safe_transient`. A proven credentials/endpoint/TLS configuration failure is nonretryable. |
| Timeout, abort, reset after possible transmission, `5xx`, redirects, malformed or unrecognized responses | Existing `unknown` / `never`; never infer nonacceptance from an SDK error name, retry flag or HTTP status alone. |

Accept standard `Retry-After` seconds or HTTP date and AWS’s documented `x-amz-retry-after` milliseconds on a
confirmed throttle. Use the later valid floor when both appear. If a supplied floor is malformed or repeated,
do not authorize an automatic retry with a shorter delay. No raw headers enter the ledger.

**Acceptance:** Exercise the actual pinned SDK over a TLS loopback with synthetic credentials and private test
transport injection. Assert signed method/path/region, exact JSON for HTML-only and HTML with text, To/Cc/Bcc,
Reply-To, attachment bytes encoded once, and the opaque attempt tag. Cover accepted, throttled and rejected
responses; missing IDs, `5xx`, partial writes, redirects, invalid TLS, dropped or truncated responses, oversized
bodies, slow credentials, deadline and abort. Count network calls, including under SDK environment overrides:
zero before worker handoff, one per successful submission, none from a late credential callback or SDK retry. Show that
concurrent submissions maintain their own fences and normalized results.

### SESHTML-03 — Verify durable queues, retry and replay

**Status:** Complete. The memory lifecycle suite passed 56 tests and the focused MongoDB run passed
94 tests on MongoDB 8.2.6, including 19 SES catalog and lifecycle tests. Both legacy catalog pairs
retain their exact validators and indexes. The SES pair enforces live refs and recovers a compatible
missing member without changing an existing catalog.

- Support SES in V1 memory. For the bundled Mongo store, use `enableSes: true` on
  [`createMongooseEmailStore`](../../packages/email-service/src/mongoose.ts), requiring explicit, distinct
  nondefault names for a separate jobs/activities pair. The legacy
  [V1 BSON validators](../../packages/email-service/src/stores/mongoose/records.ts) allow only SMTP and SendGrid
  refs in **both** collections even though `snapshot` is a generic BSON object. The opt-in pair also allows SES
  live refs; preserve existing indexes, versions and logical validation. Keep the default and SMTP-capacity
  catalogs unchanged. Reject unsupported SES inserts before mutation; disallow `enableSes` with `smtpCapacity`.
- Use the existing [collection readiness checks](../../packages/email-service/src/stores/mongoose/schema.ts).
  Check both existing members of the opt-in pair before installing a missing sibling; recover installation of
  a missing member of a compatible pair. Reject legacy/mismatched catalogs on an SES-configured handle, and
  reject the SES catalog on an older/default handle. No automatic `collMod`, relabeling or copying jobs.
- **Acceptance:** On memory and a real MongoDB replica set, cover regular enqueue, mixed producer-only batch
  admission, JSON outbox relay through both prepared-admission entrypoints and stale-hash rejection before
  replay lookup. Replay old retained SMTP and SendGrid rows with their original hashes. A worker can deliver a
  stored snapshot without a registry. A confirmed throttle followed by success sends identical frozen content,
  addresses and attachments without rerendering; the attempt tag and signature may change. Dropped acknowledgement,
  `5xx` or post-handoff lease recovery leaves an `unknown` hold and emits no second POST. Verify acceptance,
  projection, cleanup, retained reads after pruning the payload, redaction, and missing-profile behavior.

### SESHTML-04 — Ship the installed contract and operator guidance

**Status:** Complete. The four `/ses` outputs are built and covered by the CI artifact checks. The optional
SDK peer is isolated from the root and other subpaths. Both tarball shapes passed installed ESM and
CommonJS checks on Node 24.0.0, including the SES examples in the shipped README.

- Wire the `/ses` export and build together in [`package.json`](../../packages/email-service/package.json)
  and [`tsup.config.ts`](../../packages/email-service/tsup.config.ts). Isolate the SES SDK peer from root
  declarations/runtime and all other subpaths. Include the four `.js`, `.mjs`, `.d.ts` and `.d.mts` outputs in
  the [CI artifact contract](../../scripts/ci-test-artifacts.test.mjs). Update the lockfile and packed fixtures
  for the optional SDK peer and tested floor.
- Update the [shipped README](../../packages/email-service/README.md) with canonical imports, staging and worker
  examples, IAM credentials and the verified/regional sender prerequisites. Explain sandbox and recipient-based
  regional quotas, IAM policies, SES acceptance versus delivery, and how to correlate an `unknown` hold by
  attempt UUID if the sender’s
  [default configuration set](https://docs.aws.amazon.com/ses/latest/dg/managing-configuration-sets.html#default-config-sets)
  publishes SES events. An absent event proves nothing about transmission; redrive is the existing explicit
  operator decision with duplicate risk.
- **Acceptance:** Add `test:ses` to the serial [package runner](../../packages/email-service/test/run.mjs).
  Extend [packed-consumer checks](../../packages/email-service/test/packed-consumer/packaging.test.mjs) for
  the regular and flattened release packages: strict ESM/CommonJS declarations and JSDoc, no-peer core use,
  SES-only peer and all-peer profiles, and the installed README example with network access guarded. Run
  the full serial package suite and smoke-test both formats on Node 24. Automated checks require no AWS
  account, credential discovery, or live sends.

## Rollout and rollback

1. Keep legacy Mongo catalogs in place. Provision an SES-capable pair if using Mongo, and deploy compatible
   readers, relays, admin tools and workers before enabling SES producers. Every worker sharing that
   queue/scope needs the matching SES profile and required attachment resolvers; old readers reject the kind.
2. Keep each profile key on the same AWS account, region and sending route while work is queued or held.
   Use a new key for a new route. Admission deduplication applies within the original backing and scope,
   and profile changes affect the fingerprint; moving an existing event to a new route is not a retry.
3. For rollback, stop producing SES snapshots. Keep compatible readers and the SES profile for staged
   outboxes, queued jobs and uncertain holds until those are resolved and retained rows are pruned under the
   normal retention policy. Roll old binaries back onto their original catalog only; do not copy or resend
   previously admitted work.

## Verification commands

Run package lanes serially in one checkout. For lanes using `os.tmpdir()`, use a fresh,
`git check-ignore`-verified `_tmp*` directory under `<repo-root>` as the absolute `TMPDIR`.
To use the [verified MongoDB 8.2.6 fixture](../task-artifacts/email-service/20261121-email-managed-attachments/att-03-handoff.md#proof-and-reproducibility),
set `MONGOMS_SYSTEM_BINARY` to its absolute path, `MONGOMS_VERSION=8.2.6`, and `MONGOMS_RUNTIME_DOWNLOAD=false`.
Set `EMAIL_SERVICE_CONSUMER_NODE` to the absolute path of Node 24.0.0 to test both installed formats on the
minimum supported runtime. Run the CI artifact checks with `umask 022` so their fixtures have the expected
permissions.

```sh
pnpm --filter @web-ts-toolkit/email-service test
# After a build, to verify just the installed boundary:
pnpm --filter @web-ts-toolkit/email-service test:packed-consumer
pnpm test:ci:check
pnpm lint
git diff --check
```

## Verification results

The serial package run used Node 26.12.1, pnpm 11.24.0, MongoDB 8.2.6, SeaweedFS 4.54, and Azurite 3.38.0.
The installed consumers and their TypeScript invocations used Node 24.0.0.

<!-- prettier-ignore -->
| Check | Result |
| --- | --- |
| Workspace frozen offline install, package build, and typecheck | Passed |
| Serial Vitest lanes | 961 passed: 335 unit, 56 memory lifecycle, 65 SMTP, 93 SendGrid, 88 SES, 168 MongoDB, 89 S3, 62 Azure, and 5 mixed managed-delivery. Two opt-in SMTP timing cases were skipped. |
| Packed consumers | 18 passed: ordinary and flattened tarballs, seven peer profiles each, strict NodeNext ESM/CommonJS and Bundler declarations, emitted JSDoc, and guarded installed examples. |
| `pnpm test:ci:check` | 615 passed; active CI model and workflow agreement validated. |
| Repository lint, touched-file formatting, and whitespace | Passed |

The serial run passed through the Vitest lanes, then its forced-offline packed run stopped on the uncached
Azure transitive `xml-naming@0.3.1`. With normal registry fallback, the packed lane passed on the same build.
The lockfile did not change during verification.

Provider calls used local synthetic fixtures. No live SES sending, package publication, downstream rollout,
or full workspace test run was performed. The maintained fixtures and commands above reproduce the checks;
raw logs, downloaded binaries, and generated packed consumers are omitted.

**Planning baseline:** Repository revision `2a9cfc01`, the published SES SDK package metadata, and the
official AWS references above.
