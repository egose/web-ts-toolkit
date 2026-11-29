# Email Service: Send custom HTML through Azure Communication Services Email

Created: `2026-11-28T19:28:54-07:00` · Status: **deferred — implementation not started**.

Microsoft will [retire ACS Email on September 30, 2028](https://learn.microsoft.com/en-us/azure/communication-services/acs-retirement-and-breaking-changes-guide#acs-email),
including its SMTP and REST interfaces. The whole task (ACSHTML-01 through ACSHTML-04) is deferred for that reason.
The design and verification plan below are retained for reference. Microsoft 365 High Volume Email (internal only)
and Exchange Online are separate services; neither is part of this task.

## Proposed outcome and feasibility

The proposed Azure Communication Services (ACS) Email provider would let applications supply a final subject,
HTML and optional plain text. The normal registry, admission, outbox, worker and admin flows in
`@web-ts-toolkit/email-service` would handle that frozen message alongside SMTP and both
[SendGrid variants](20261128-161449-email-service-sendgrid-custom-html.md).
Feasibility was reviewed against `2a9cfc01` and Microsoft’s REST documentation.

[Send](https://learn.microsoft.com/en-us/rest/api/communication/email/email/send?view=rest-communication-email-2025-09-01)
accepts `content.html` on `POST /emails:send`. HTML-only mail is valid; Microsoft’s
[quickstart](https://learn.microsoft.com/en-us/azure/communication-services/quickstarts/email/send-email)
requires at least one of HTML or plain text. A `202` starts a long-running operation.
[Get Send Result](https://learn.microsoft.com/en-us/rest/api/communication/email/email/get-send-result?view=rest-communication-email-2025-09-01)
reports when the operation succeeds or fails. `Succeeded` means ACS has sent the message **out for delivery**;
recipient delivery is a separate signal. Use the stable `2025-09-01` data-plane API for both calls.

**If revisited:** This adapter would be a transition option. Confirm the workload still has ACS access, needs REST
submission or operation status, and has an exit path before retirement. Until retirement, a workload that only needs
to send HTML through an eligible ACS resource can use the
[existing SMTP profile](../../packages/email-service/README.md#configure-an-smtp-profile) with
[ACS SMTP](https://learn.microsoft.com/en-us/azure/communication-services/quickstarts/email/send-email-smtp/send-email-smtp)
with `smtp.azurecomm.net`, port 587, required STARTTLS, and the ACS SMTP username and Entra app client secret.
Pair it with the existing local HTML template path. That option requires no new provider or queue format and does
not provide REST operation status.

## Proposed public contract

- Root named exports: `defineAzureCommunicationEmailHtmlTemplate<I>`, `AzureCommunicationEmailHtmlTemplate<I>`,
  `AzureCommunicationEmailHtmlPreparedFields`, and `AzureCommunicationEmailSnapshot`.
- `@web-ts-toolkit/email-service/azure-communication-email`: `createAzureCommunicationEmailProvider({ key, endpoint, accessKey })`
  and `AzureCommunicationEmailProviderOptions`. `endpoint` is the public ACS **Communication Services** resource
  origin, normally `https://<resource>.communication.azure.com`; `accessKey` is the Base64 resource key. Keep both
  in trusted worker configuration. The app needs a MailFrom address on a
  [domain linked to that resource](https://learn.microsoft.com/en-us/azure/communication-services/quickstarts/email/connect-email-communication-resource).
- The definition is `kind: 'azure-communication-email-html'`. Its `parseInput` determines command input, and
  `prepare` can be synchronous or asynchronous. The V1 snapshot is `kind: 'azure-communication-email'`, with
  `subject`, `html`, optional `text`, and a matching `{ kind, key, mode: 'live' }` provider ref. The kind already
  identifies the format; no `contentKind`, `templateId`, `parseData`, `values` or hosted-template data participates
  in this route. Only the ref goes into a command or snapshot; producers do not need the access key.

Example of staging without a queue or provider call:

```typescript
import { createEmailTemplateRegistry, defineAzureCommunicationEmailHtmlTemplate } from '@web-ts-toolkit/email-service';

const receipt = defineAzureCommunicationEmailHtmlTemplate({
  kind: 'azure-communication-email-html',
  revision: 'v1',
  defaults: { from: { address: 'billing@example.invalid' } }, // Use a linked MailFrom address in production.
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
  provider: { kind: 'azure-communication-email', key: 'transactional-acs', mode: 'live' },
});
```

<!-- prettier-ignore -->
| Frozen input | ACS request |
| --- | --- |
| `envelope.from.address` | `senderAddress`. Reject a From `name` in defaults, prepared fields and snapshots: a From display name is [configured on the Azure sender](https://learn.microsoft.com/en-us/azure/communication-services/quickstarts/email/add-multiple-senders). |
| To, Cc and Bcc | `recipients.to`, `.cc` and `.bcc`, preserving groups and order. Mailboxes map to `{ address, displayName? }`. Omit empty optional groups. |
| Optional Reply-To | One entry in `replyTo`, using the same mailbox mapping. |
| `subject`, `html`, optional `text` | `content: { subject, html, plainText? }`; omit `plainText` when no text was supplied. |
| Verified attachment bytes and refs | `attachments: [{ name, contentType, contentInBase64 }]`; regular attachments only, subject to [Azure’s MIME limits](https://learn.microsoft.com/en-us/azure/communication-services/concepts/email/email-attachment-allowed-mime-types). |

Use the shared [message limits](../../packages/email-service/src/constants.ts): a nonblank, header-safe subject
(512 UTF-8 bytes), nonempty HTML (512 KiB), optional nonempty text (256 KiB), a 1 MiB canonical snapshot, and
50 total recipients with at least one To. Keep the existing five attachments, 2 MiB each and 5 MiB total of raw
bytes. Check the encoded UTF-8 request after Base64 against an 8 MiB package cap, below Azure’s documented
[10 MB request limit](https://learn.microsoft.com/en-us/azure/communication-services/concepts/service-limits#size-limits-for-email).
Preserve valid text and markup exactly; the application owns interpolation and escaping.

Scope the first release to access-key HTTPS for the standard public ACS endpoint. Microsoft Entra authentication
for REST, provider fallback, inline attachments, custom headers/tracking overrides, durable status polling and
delivery webhooks are outside this task. There is no SendGrid-style `sandbox`/`validated` mode; tests use a local
peer. The existing Azure Blob attachment adapter can supply bytes through an attachment resolver and is a separate
integration. The larger SMTP-only queue remains SMTP-only.

## Deferred implementation tasks

### ACSHTML-01 — Add the V1 contracts and typed preparation

**Status:** Deferred; not started.

- Extend [`ProviderRef` and `EmailSnapshot`](../../packages/email-service/src/contracts/message.ts),
  [`ConfiguredEmailProvider` and `ProviderResult`](../../packages/email-service/src/contracts/provider.ts), and
  the [message](../../packages/email-service/src/internal/message-codecs.ts) and
  [attempt](../../packages/email-service/src/internal/attempt-codecs.ts) codecs. Add ACS-specific reasons
  `azure_communication_email_accepted`, `azure_communication_email_throttled` and
  `azure_communication_email_rejected` using the outcomes below. Enforce the provider kind, live mode,
  stage and phase through the worker, stored ledger and activity codecs. For ACS, only confirmed success exposes
  `providerMessageId`, equal to the known attempt UUID; no SMTP message ID or per-recipient evidence.
- Add the [registry definition](../../packages/email-service/src/templates/registry.ts) and
  [template types](../../packages/email-service/src/contracts/template.ts). Reuse the final HTML field validator
  and existing callback capture, attachment, envelope and scheduling checks. Tie ACS definitions to ACS refs
  before any callbacks, and narrow `from` to address-only in the new definition, prepared and snapshot types.
  Keep the current inference for direct and helper-defined templates and for widened `TemplateMap` consumers.
- Keep `version: 1` and existing hash inputs. The snapshot hash covers the literal contents; the
  [admission fingerprint](../../packages/email-service/src/internal/command-codecs.ts) keeps its current inputs
  (including the provider ref and business intent). Preserve old snapshot bytes, hashes and attempt digests.
- **Acceptance:** Type and runtime tests cover HTML with and without text, raw and helper definitions, sync and
  async capture, invalid or over-limit UTF-8 and aggregate bytes, wrong profiles, a named From, mixed template
  fields, and an SMTP-capacity binding. Omitted text is valid; explicit `undefined`, `null` and empty text are
  invalid. Wrong-kind or malformed evidence cannot become acceptance or authorize a retry. Legacy SMTP and
  hosted/HTML SendGrid fixtures still decode with their original fingerprint and hash.

### ACSHTML-02 — Implement signed, bounded Send and Get Send Result

**Status:** Deferred; not started. Depends on ACSHTML-01.

- Use Node HTTPS and the [documented ACS HMAC signing contract](https://learn.microsoft.com/en-us/azure/communication-services/tutorials/hmac-header-tutorial).
  Choose direct REST so the worker controls the sole POST and the polling budget without SDK retries or a peer
  dependency. Validate the endpoint and key without I/O. Accept only the supported HTTPS resource origin with
  optional trailing slash, no custom port, credentials, path, query or fragment. Use verified TLS to the
  configured hostname; no redirects, proxy or custom transport in the public API. Reuse existing bounded HTTPS
  and retry-header code where it preserves the [SendGrid transport contract](../../packages/email-service/src/providers/sendgrid/submit.ts).
- Use [shared provider preflight](../../packages/email-service/src/internal/provider-preparation.ts) to
  detach and verify the snapshot and attachment bytes and encode the exact request before handoff. Send one
  POST per prepared submission, only after acknowledged handoff in the worker. Supply the package attempt UUID
  as `Operation-Id`. Sign the method, fixed path/query, date, host and hash of the bytes actually sent; sign GETs
  independently with the empty body hash. `Operation-Id` is for correlation. Azure’s
  [repeatability headers](https://learn.microsoft.com/en-us/rest/api/communication/repeatable-requests) are a
  separate, time-limited protocol; this adapter does not rely on them to replay a POST.
- Poll only after a complete `202` with a valid result and a single `Operation-Location` pinned to the same
  HTTPS origin, known operation UUID and documented status path/API version. Validate IDs case-insensitively;
  construct the GET target locally. Reject cross-origin, malformed, duplicate or conflicting location/ID evidence
  without making a status request. Allowlist status values and cap each response at 64 KiB including framing.
- Use one monotonic `ProviderCall` budget across DNS, TLS, POST, polling waits and GETs. Make at most five
  status requests. After each nonterminal response (including the initial `202`), wait five seconds or the
  valid `Retry-After` floor, whichever is longer. A floor beyond the remaining budget or an invalid or
  repeated `Retry-After` on a response that needs a delay ends the attempt as `unknown`. A complete GET
  `429` with unambiguous timing may lead only to another GET within the same bounds. Stop timers and close
  active I/O before settling on abort, timeout or completion. Do not extend the worker’s lease or restart
  polling after the attempt ends.

<!-- prettier-ignore -->
| Evidence | Attempt outcome |
| --- | --- |
| Complete status `200`, matching ID, `Succeeded` | `accepted` / `never`; store the known operation UUID in `providerMessageId`. |
| Complete status `200`, matching ID, `Failed` or `Canceled` | `rejected` / `never`; report the operation failure without raw Azure error text or per-recipient claims. |
| Complete POST `429` with `Retry-After` absent or valid and unambiguous | `rejected` / `safe_transient`; forward any valid retry floor to the queue. The adapter itself makes no second POST. |
| Definitive POST rejection (`400`, `401`, `403`, `404`, `405`, `413`) | `rejected` / `never`. |
| Proven pre-POST transient connection failure | Existing `not_transmitted` / `safe_transient`; a TLS configuration failure is terminal. |
| Ambiguous POST or inconclusive status (`NotStarted`/`Running` past the budget, GET `404`, invalid/truncated response, expiry of the polling budget, abort, etc.) | `unknown` / `never`; no automatic resend. A `202` alone cannot produce acceptance. |

**Acceptance:** Loopback TLS tests use a trusted test CA, synthetic mailboxes and a synthetic key. Assert exact
JSON, independently derived POST/GET signatures, one POST, preserved Unicode/HTML and verified attachment Base64.
Exercise both terminal responses, aborted/stalled/late responses at each phase, GET throttling and its retry floor,
oversized/malformed responses, redirects, invalid TLS, foreign operation locations and mismatched UUIDs. Show that
preflight makes no network request, a prepared submission is one-shot, and neither a secret nor a raw provider
message/URL escapes in diagnostics.

### ACSHTML-03 — Verify durable queues, replay and retention

**Status:** Deferred; not started. Depends on ACSHTML-02.

- V1 memory would support ACS directly. Mongo would require **opt-in on a separate jobs/activities pair**: propose
  `enableAzureCommunicationEmail: true` on [`createMongooseEmailStore`](../../packages/email-service/src/mongoose.ts),
  with explicit fresh collection names for first provisioning. The
  [V1 BSON validators](../../packages/email-service/src/stores/mongoose/records.ts) restrict `provider.kind` in
  **both** collections even though `snapshot` itself is an object. Widen the enum for the opt-in pair to include
  ACS and retain strict logical checks for live mode and evidence. The [exact readiness checks](../../packages/email-service/src/stores/mongoose/schema.ts)
  should reject an incompatible pair before provisioning either half where an existing member mismatches.
  The default catalogs, indexes and record shape stay valid for legacy consumers. Reject ACS insertion on a
  non-opted-in handle before any write, and reject combination with `smtpCapacity`. No in-place catalog rewrite.
- Prove the new kind passes claim, handoff, finish, activity projection and admin/retention reads with or
  without the payload still present. A worker reads a stored snapshot without a registry. The post-handoff
  recovery of an interrupted attempt remains `unknown`. Reconciliation can use the attempt UUID to
  [look up the ACS operation](https://learn.microsoft.com/en-us/rest/api/communication/email/email/get-send-result?view=rest-communication-email-2025-09-01)
  on the original resource; a missing status is not proof of non-submission. Use the existing unknown hold
  and explicit resolution flow.
- **Acceptance:** On memory and a real MongoDB replica set, cover ordinary admission, a mixed producer-only
  batch, JSON outbox relay through both prepared entrypoints, and stale-hash rejection before replay lookup.
  Show same-key replay without rerender, old persisted SMTP/SendGrid replay, and a confirmed POST `429` followed
  by success: the retry has identical body bytes and a new attempt/operation UUID. A lost POST ack, poll failure
  or expired post-handoff lease leaves an `unknown` hold and emits no second POST. Verify redacted summaries and
  activities. On Mongo, prove the old pair still opens unchanged, the new pair admits and projects ACS rows,
  and mismatched/partially configured catalogs fail closed.

### ACSHTML-04 — Ship documentation, entrypoints and installed verification

**Status:** Deferred; not started. Depends on ACSHTML-03.

- Wire the subpath in [`package.json`](../../packages/email-service/package.json) and
  [`tsup.config.ts`](../../packages/email-service/tsup.config.ts) and cover its four emitted files in the
  [CI build artifact contract](../../scripts/ci-test-artifacts.test.mjs). Test root and subpath imports in strict
  ESM and CommonJS from the ordinary and flattened release tarballs, including with no optional peers. Assert
  useful declaration JSDoc and reject wrong profile kinds/modes, unsupported fields and cross-provider evidence.
- Update the [shipped README](../../packages/email-service/README.md) with the link to Microsoft’s retirement
  notice, a packed-consumer-tested HTML example and worker configuration, and the MongoDB setup and rollback
  below. Explain that send and status calls have separate Azure quotas. The worker’s
  [default provider budget](../../packages/email-service/src/constants.ts) is 15 seconds; even the initial ACS
  `Retry-After` can exceed it. Show how to configure the existing provider, lease and run budgets together
  (e.g. 60 s provider, 90 s lease, 75 s run) without promising ACS will finish in that window. Describe
  status lookup by attempt UUID, redrive’s duplicate risk, and the distinction between provider acceptance
  and inbox delivery.
- **Acceptance:** Add `test:azure-communication-email` to the serial package runner, distinct from the Azure
  Blob tests. Build and typecheck on Node 24+, run the full package suite, and verify lint and the CI artifact
  contract. Run the installed example with a network guard and smoke-test both module formats on Node 24.
  Record actual results and gaps here. No live Azure credentials or account are required for automated checks.

## Proposed rollout, rollback and retirement

1. Keep existing Mongo pairs on their current catalog. Provision an ACS-capable pair where needed, then deploy
   compatible readers, relays, admins, resolvers and the matching ACS profile to all workers on that queue/scope
   before producing ACS snapshots. Older binaries cannot decode this provider kind. Custom adapters need to
   handle the expanded provider, snapshot and evidence unions.
2. Route new business work to the ACS-enabled queue only after readiness. Preserve the original queue for
   staged or admitted work; admission idempotency is per backing/scope, and the provider ref contributes to the
   fingerprint. Moving an existing event to a new queue or profile is not a retry. Keep a profile key bound
   to the same ACS resource while it has queued jobs or unknown holds.
3. For rollback or retirement, disable ACS producers first. Drain pending outbox entries and queued work,
   reconcile uncertain sends against the original resource, and keep compatible readers for retained job and
   activity rows until normal retention removes them. An idle worker does not prove the queue is drained.
   The legacy deployment keeps using its original catalog; do not point it at the ACS-capable pair or copy
   jobs to a replacement provider. Execute the workload’s exit plan before Microsoft retires the service.

## Planned implementation verification

Run package lanes serially in one checkout. For standalone lanes using `os.tmpdir()`, set `TMPDIR` to a
fresh, `git check-ignore`-verified `_tmp*` directory under `<repo-root>`. The
[package runner](../../packages/email-service/test/run.mjs) prepares scratch for the complete run.

```sh
pnpm --filter @web-ts-toolkit/email-service test
pnpm test:ci:check
pnpm lint
git diff --check
```

**Planning evidence:** The references above establish API feasibility and the store compatibility constraints.
No provider code, catalog changes, tests against a live ACS resource, or mail sends were performed for this plan.
