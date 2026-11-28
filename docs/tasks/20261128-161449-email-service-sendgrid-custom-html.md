# Email Service: Send custom HTML through the SendGrid API

Created: 2026-11-28 16:14:49 UTC.

Status: **complete**. SGHTML-01 through SGHTML-04 were implemented and verified in order. Feasibility was checked
against source revision `971344c230ab` and the SendGrid API reference.

## Outcome

An application can use one `createSendGridProvider` profile to send either a hosted dynamic template or its own
finished HTML. It chooses per registered definition. Both use the normal prepare, enqueue, worker and admin APIs,
including the existing live and sandbox modes.

[SendGrid Mail Send](https://www.twilio.com/docs/sendgrid/api-reference/mail-send/mail-send) documents both request
shapes on `POST /v3/mail/send`; its `MailSendNoTemplate` example uses a message-level `subject` and `content` without
a `template_id`. Today the [registry](../../packages/email-service/src/templates/registry.ts) requires `values` and
`parseData` for all definitions, the [snapshot decoder](../../packages/email-service/src/internal/message-codecs.ts)
rejects HTML on SendGrid messages, and the [request encoder](../../packages/email-service/src/providers/sendgrid/profile.ts)
always emits template fields. These are the three boundaries to change. The HTTPS transport, credentials and delivery
outcomes can be reused.

## Public contract

The root named export `defineSendGridHtmlTemplate<I>` uses `kind: 'sendgrid-html'`, the usual `revision`, optional
address defaults, synchronous `parseInput`, and sync or async `prepare(input, context)`. The host returns final
strings together with the existing envelope and delivery fields. This path does not accept `templateId`, `parseData`
or `values`. The package sends the markup as supplied; interpolation, escaping of untrusted values and any
sanitization belong to the host.

Example:

```typescript
import { createEmailTemplateRegistry, defineSendGridHtmlTemplate } from '@web-ts-toolkit/email-service';

const receipt = defineSendGridHtmlTemplate({
  kind: 'sendgrid-html',
  revision: 'v1',
  defaults: { from: { address: 'billing@example.invalid' } },
  parseInput(value) {
    if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 1) throw new Error('Expected order ID');
    return value;
  },
  prepare(orderId) {
    return {
      to: [{ address: 'buyer@example.invalid' }],
      subject: `Receipt for order ${orderId}`,
      html: `<p>Payment received for order <strong>${orderId}</strong>.</p>`,
      text: `Payment received for order ${orderId}.`, // Optional.
    };
  },
});

const registry = createEmailTemplateRegistry({ receipt });
const staged = await registry.prepare('billing', {
  templateKey: 'receipt',
  input: 42,
  intent: { orderId: 42 },
  key: { kind: 'single', idempotencyKey: 'receipt-42' },
  provider: { kind: 'sendgrid', key: 'transactional', mode: 'sandbox' },
});
```

Both variants keep `snapshot.kind: 'sendgrid'`, the same `ProviderRef`, and the V1 queue. They are distinguished
**inside the snapshot**, independently of live/sandbox:

| Definition                        | Frozen SendGrid snapshot fields                                                   | Mail Send JSON                                                                                |
| --------------------------------- | --------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------- |
| Existing `defineSendGridTemplate` | `templateId`, `data`; no new tag                                                  | `template_id` and `personalizations[0].dynamic_template_data`                                 |
| New `defineSendGridHtmlTemplate`  | `contentKind: 'html'`, `subject`, `html`, optional `text`; no template ID or data | Message-level `subject` and `content`; optional `text/plain` first, then required `text/html` |

Require a nonblank, header-safe subject (512 UTF-8 bytes max), nonempty HTML (512 KiB max), and nonempty text
**if supplied** (256 KiB max). Omitted text is valid; an explicit `undefined`, `null`, or empty string is not.
Preserve valid strings exactly. Use the existing [limits](../../packages/email-service/src/constants.ts): 1 MiB
for the entire canonical V1 snapshot, 50 recipients total with at least one To, existing attachment bounds, and
8 MiB for the encoded HTTPS request. The 64 KiB dynamic-data limit does not apply to a final HTML string.
Local Handlebars/SMTP and the SMTP-only capacity option keep their existing contracts.

## Implementation tasks

### SGHTML-01 — Teach readers and the SendGrid provider both formats

**Status: complete.** Typecheck, 315 unit tests and 93 SendGrid tests passed. The wire tests exercise hosted
and HTML sends through the same live profile and confirm the sandbox payload. The hosted snapshot hash is unchanged.

- Extend [`EmailSnapshot`](../../packages/email-service/src/contracts/message.ts) so the exported
  [`SendGridSnapshot`](../../packages/email-service/src/contracts/provider.ts) is a disjoint union. A custom adapter
  can narrow with `snapshot.contentKind === 'html'`. Never add a default tag to old snapshots, including while
  reading: that would change their canonical hashes.
- Use the same strict content validation for preparation, staged/stored snapshot decoding and direct provider
  preflight. Reuse `validateSubject`, UTF-8 limits and exact own-data-field readers. Reject missing or mixed fields,
  unknown tags, accessors, and SendGrid HTML with an SMTP binding; keep historical SMTP body validation intact.
- In the SendGrid encoder, vary only the content fields. Preserve the single personalization, To/Cc/Bcc grouping,
  From/Reply-To, verified Base64 attachments and sandbox settings. No template fields in HTML requests, no
  `subject`/`content` in dynamic-template requests, and no internal discriminator in either request. Check encoded
  size before handoff and retain one POST per submission attempt.
- **Acceptance:** Extend [codec](../../packages/email-service/test/unit/codecs.test.ts),
  [preflight](../../packages/email-service/test/sendgrid/profile.test.ts) and
  [loopback HTTPS](../../packages/email-service/test/sendgrid/https.test.ts) tests. Assert exact parsed request
  bodies for HTML alone and HTML with text, including Unicode and literal `{{braces}}`. Exercise both formats on
  the same profile and HTML in sandbox. Invalid direct submissions fail before DNS or HTTP. Keep the existing
  dynamic-template wire assertions.

### SGHTML-02 — Add typed preparation to the registry

**Status: complete.** Typecheck, build and 323 unit tests passed. The root declarations export
`defineSendGridHtmlTemplate`, `SendGridHtmlTemplate` and `SendGridHtmlPreparedFields`.

- Add the helper and its public definition/prepared-field types to the [root entry](../../packages/email-service/src/index.ts).
  Update [`TemplateMap`, `TemplateDefinitions` and `TemplateCommand`](../../packages/email-service/src/contracts/template.ts)
  so the HTML key infers `input` from `parseInput` and accepts only SendGrid live/sandbox refs. Keep the current
  `parseData`/`prepare` inference for both existing kinds, including definitions passed directly to the registry.
- Share address defaults, envelope, schedule/expiry, priority, correlation and attachment checks. Capture HTML fields
  in the existing callback result validator, using its synchronous or first-fulfillment capture semantics. Use existing
  abort/deadline and callback-error handling. Preparing HTML requires no Handlebars evaluation, provider, network
  call or queue.
- **Acceptance:** Exercise sync and async preparation, missing/empty/mixed content, control characters in the subject,
  invalid Unicode, exact individual UTF-8 limits and one byte over, and an escaped JSON body that exceeds the
  aggregate bound. Include valid HTML above 64 KiB. Wrong provider refs fail before host callbacks; an SMTP-capacity
  registry rejects the new definition. Extend the [type fixture](../../packages/email-service/test/unit/template-types.ts)
  for concrete and widened maps, raw definitions, service and batch commands, and invalid input/provider combinations.

### SGHTML-03 — Prove queue compatibility, replay and retry behavior

**Status: complete.** Typecheck, 324 unit tests, 46 memory lifecycle tests and six focused MongoDB 8.2.6 lifecycle
tests passed. The HTML retry emitted identical bytes after a confirmed `429`; an ambiguous response left the job
`unknown` without another POST. The [fixed pre-change outbox](../../packages/email-service/test/unit/template-fixtures.ts)
was admitted and replayed on the memory clock. The [MongoDB regression](../../packages/email-service/test/mongodb/lifecycle.test.ts)
used the same outbox to seed a retained expired V1 row, then read and replayed it through the normal APIs.

- The [V1 MongoDB validator](../../packages/email-service/src/stores/mongoose/records.ts) accepts a BSON object for
  `snapshot`; [job reads](../../packages/email-service/src/internal/job-record.ts) validate its content and hash
  in the package. Keep collection validators, indexes and record versions unchanged. Use a fixed pre-change staged
  dynamic-template fixture with its original hashes to prove that old outboxes and retained jobs remain readable
  and replayable.
  The baseline registry at `971344c230ab`, run with the [unit template fixtures](../../packages/email-service/test/unit/template-fixtures.ts)
  and their fixed clock, produced `snapshotHash` `cf50b72f3e106904277982dfec8a09bfea322925f45c8629824b5da659c3dad3`
  for `remoteCommand`.
- The [staged command codec](../../packages/email-service/src/internal/command-codecs.ts) must include the HTML
  fields in `snapshotHash`, but **not** in the admission fingerprint. Ordinary enqueue replays the retained winner
  for the same scope/key/fingerprint without running `prepare` again, even if the definition changed. Conflicting
  intent still fails. Both `enqueuePrepared` entrypoints must validate the staged bytes before lookup and reject a
  changed body with a stale hash.
- **Acceptance:** Exercise the [memory](../../packages/email-service/test/lifecycle/memory.test.ts) and
  [MongoDB](../../packages/email-service/test/mongodb/lifecycle.test.ts) lifecycle suites. Cover JSON-round-tripped
  outbox relay, ordinary and mixed-batch admission, and a worker reading the persisted snapshot without a registry.
  Check live `202` acceptance and sandbox `200` validation. On a definitive `429` followed by success, the retry
  sends identical content without rerendering; an ambiguous post-handoff response remains `unknown` with no
  automatic resend. Verify summaries and activities omit the subject, bodies, addresses and attachment bytes.

### SGHTML-04 — Ship the usage example and verify the installed contract

**Status: complete.** The [shipped README example](../../packages/email-service/README.md#prepare-app-supplied-html-for-sendgrid)
compiles and runs from the installed tarball, and the packed ESM and CommonJS declarations enforce the disjoint
snapshot shapes. The full serial package suite and a Node 24.0.0 installed smoke check passed.

- Update the [package README](../../packages/email-service/README.md): support table, working custom HTML example
  alongside the hosted example, provider configuration, and the rollout notes below. Explain that existing
  `defineSendGridTemplate` callers keep their API. Custom providers or stores that assume every SendGrid snapshot
  has `.templateId` and `.data` must narrow the new union; route HTML only to profiles that support it.
- Wire the example into the [packed README checks](../../packages/email-service/test/packed-consumer/readme.mjs).
  Update the [runtime export expectations](../../packages/email-service/test/packed-consumer/fixtures/runtime.mjs)
  and strict ESM/CommonJS type fixtures. Verify the shipped helper, declarations and JSDoc through package imports,
  with no SendGrid SDK, SMTP peer, or new subpath.
- **Acceptance:** Run the package's serial suite, record the actual results and any unrun checks here, and confirm
  the existing template and SMTP paths still pass. Wire tests use the existing TLS loopback fixture and synthetic
  addresses; no live SendGrid account is required.

## Rollout and rollback

1. Upgrade every process that can read the affected V1 queue or a staged outbox: relays, workers/providers, services
   doing admission replay, admin/maintenance processes and custom adapters. Old decoders reject the HTML variant
   even though the MongoDB catalog accepts it.
2. Enable producers to stage or enqueue HTML only after those readers are compatible. Existing dynamic jobs need no
   backfill, template re-registration or new API key.
3. To roll back, stop producing HTML first. Keep compatible readers for pending outbox entries, retries/unknown holds
   and retained HTML snapshots until those payloads have been handled and pruned under normal retention. A queue
   with no due jobs may still contain terminal snapshots that old readers cannot decode. Do not regenerate or
   resend messages to downgrade.

## Verification commands

During implementation, run `typecheck`, `test:unit`, `test:sendgrid`, `test:lifecycle` and `test:mongodb` for the
tasks they cover; build before running `test:packed-consumer` on its own. For individual lanes that use temporary
files, set `TMPDIR` to the absolute path of a fresh, `git check-ignore`-verified `_tmp*` directory under the checkout.

Final checks from the repository root on Node.js 24 or later:

```sh
pnpm --filter @web-ts-toolkit/email-service test
pnpm lint
git diff --check
```

The [package test runner](../../packages/email-service/test/run.mjs) sets up repository-local scratch and runs build,
typecheck, unit, lifecycle, SMTP, SendGrid, MongoDB, attachment integrations and packed consumers in order.

## Verification results

The serial package run passed on Node 26.12.1 with MongoDB 8.2.6, SeaweedFS 4.54 and Azurite 3.38.0.
Use the [verified MongoDB binary recipe](../task-artifacts/email-service/20261121-email-managed-attachments/att-03-handoff.md#proof-and-reproducibility)
to reproduce the fixture setup.

<!-- prettier-ignore -->
| Check | Result |
| --- | --- |
| Package build and typecheck | Passed |
| Vitest | 833 passed: 324 unit, 46 memory lifecycle, 65 SMTP, 93 SendGrid, 149 MongoDB, 89 S3, 62 Azure, and 5 mixed managed-delivery. The two opt-in SMTP timing cases were skipped. |
| Packed consumers | 16 passed: ordinary and flattened release tarballs, including installed examples and strict ESM/CommonJS declarations. |
| Node 24.0.0 | Installed ordinary-tarball smoke passed in both ESM and CommonJS: prepare literal HTML, relay a JSON outbox and preflight through the SendGrid profile without optional peers. |
| Repository lint, touched-file formatting and whitespace | Passed |

SMTP and SendGrid traffic went only to synthetic loopback peers. No live SendGrid, publication, downstream rollout or
full workspace test run was performed. The maintained fixtures and commands above reproduce the checks; raw logs,
downloaded binaries and temporary packed consumers are omitted.
