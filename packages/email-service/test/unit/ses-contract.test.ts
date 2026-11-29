import { randomUUID } from 'node:crypto';
import { describe, expect, it, vi } from 'vitest';
import {
  createEmailTemplateRegistry,
  defineSesHtmlTemplate,
  type ProviderResult,
  type SesHtmlPreparedFields,
  type SmtpCapacity,
} from '../../src';
import { DEFAULT_EXPIRY_MS, MESSAGE_LIMITS as L } from '../../src/constants';
import { activityDigest, readActivity, readStoredActivity } from '../../src/internal/activity-codecs';
import { readAttemptResult, readProviderResult } from '../../src/internal/attempt-codecs';
import { validatePreparedCommand } from '../../src/internal/command-codecs';
import { readJobRecord } from '../../src/internal/job-record';
import {
  claimJob,
  finishJob,
  markJob,
  newJob,
  reserveJobProjection,
  type JobDecision,
} from '../../src/internal/job-transitions';
import { validateSnapshot } from '../../src/internal/message-codecs';
import { readCapacityOption } from '../../src/internal/smtp-capacity';
import { readClaim, readFinish, readStoreAdmission } from '../../src/internal/store-codecs';
import { accepted, admission, claimData, finishData, fixtureId, GRID, LIVE_LEASE } from '../conformance/store-fixtures';
import {
  ATTACHMENT,
  command,
  deferred,
  FROM,
  ManualClock,
  NOW,
  parseTitle,
  SCOPE,
  SENDGRID,
  SMTP,
  TO,
} from './template-fixtures';

const SES = { kind: 'ses', mode: 'live', key: 'ses-profile' } as const;
const sesCommand = { ...command, templateKey: 'receipt', input: 'Reçu', provider: SES } as const;
const from = { address: FROM.address };
const replyTo = { address: 'replies@example.invalid' };
const body = { subject: ' Reçu 🌱 ', html: '<p>通知 {{literal}} &amp; 🌱</p>\r\n' };
const receipt = defineSesHtmlTemplate({
  kind: 'ses-html',
  revision: 'v1',
  defaults: { from, replyTo },
  parseInput: parseTitle,
  prepare: () => ({ ...body, to: [TO] }),
});
const smtpCapacity = { format: 'smtp-v2', namespace: fixtureId(1), maxRecipients: 51 } satisfies SmtpCapacity;
const badSnapshot = expect.objectContaining({ code: 'invalid_snapshot' });
const badCommand = expect.objectContaining({ code: 'invalid_command' });
const badStore = expect.objectContaining({ code: 'store_incompatible' });

describe('SES final HTML preparation and staging', () => {
  it('captures synchronous output with text, only Cc, and address defaults before later mutations', async () => {
    const text = ' 通知 {{literal}} 🌱\n';
    const cc = [{ ...TO }];
    const attachments = [{ ...ATTACHMENT }];
    const fields = { ...body, cc, text, attachments, priority: 9, correlation: { trace: 'before' } };
    const prepare = vi.fn(() => {
      queueMicrotask(() => {
        fields.html = 'changed';
        cc[0]!.address = 'changed@example.invalid';
        attachments[0]!.filename = 'changed.pdf';
      });
      return fields;
    });
    const registry = createEmailTemplateRegistry({ receipt: { ...receipt, prepare } }, { clock: new ManualClock() });
    const scheduleAt = NOW + 10;
    const staged = await registry.prepare(SCOPE, { ...sesCommand, scheduleAt });
    expect(prepare).toHaveBeenCalledWith(sesCommand.input, expect.objectContaining({ provider: SES, now: NOW }));
    expect(fields.html).toBe('changed');
    expect(staged.scheduleAt).toBe(scheduleAt);
    expect(staged.snapshot).toEqual({
      version: 1,
      template: { key: 'receipt', revision: 'v1' },
      provider: SES,
      kind: 'ses',
      envelope: { from, replyTo, to: [], cc: [TO], bcc: [] },
      preparedAt: NOW,
      expiresAt: NOW + DEFAULT_EXPIRY_MS,
      priority: 9,
      attachments: [ATTACHMENT],
      correlation: { trace: 'before' },
      ...body,
      text,
    });
    expect(validatePreparedCommand(SCOPE, JSON.parse(JSON.stringify(staged)))).toEqual(staged);
    expect(Object.isFrozen(staged.snapshot.envelope.cc[0])).toBe(true);
    expect(Object.isFrozen(staged.snapshot.attachments[0])).toBe(true);

    const changed = await registry.prepare(SCOPE, { ...sesCommand, scheduleAt });
    expect(changed.fingerprint).toBe(staged.fingerprint);
    expect(changed.snapshotHash).not.toBe(staged.snapshotHash);
    for (const update of [{ html: 'changed' }, { attachments: [{ ...ATTACHMENT, version: 'v2' }] }]) {
      expect(() => validatePreparedCommand(SCOPE, { ...staged, snapshot: { ...staged.snapshot, ...update } })).toThrow(
        badSnapshot,
      );
    }
  });

  it('captures async HTML-only output with only Bcc and omits text', async () => {
    const output = { ...body, bcc: [TO] };
    const gate = deferred<typeof output>();
    const registry = createEmailTemplateRegistry({ receipt: { ...receipt, prepare: () => gate.promise } });
    const pending = registry.prepare(SCOPE, sesCommand);
    gate.resolve(output);
    queueMicrotask(() => Object.assign(output, { html: 'changed', text: 'added afterwards' }));
    const { snapshot } = await pending;
    expect(output.html).toBe('changed');
    expect(snapshot).toMatchObject({ ...body, envelope: { to: [], cc: [], bcc: [TO] } });
    expect(snapshot).not.toHaveProperty('text');
    expect(snapshot).not.toHaveProperty('contentKind');
  });

  it('rejects wrong refs before callbacks, invalid input before prepare, and SMTP capacity', async () => {
    const parseInput = vi.fn(receipt.parseInput);
    const prepare = vi.fn(receipt.prepare);
    const definitions = { receipt: { ...receipt, parseInput, prepare } };
    const registry = createEmailTemplateRegistry(definitions);
    const call = (input: unknown) => registry.prepare(SCOPE, input as typeof sesCommand);
    for (const provider of [SMTP, SENDGRID]) {
      await expect(call({ ...sesCommand, provider })).rejects.toMatchObject({ code: 'provider_mismatch' });
    }
    await expect(call({ ...sesCommand, provider: { ...SES, mode: 'sandbox' } })).rejects.toMatchObject(badCommand);
    expect(parseInput).not.toHaveBeenCalled();
    await expect(call({ ...sesCommand, input: 42 })).rejects.toMatchObject({ code: 'invalid_input' });
    expect(prepare).not.toHaveBeenCalled();
    expect(() => createEmailTemplateRegistry(definitions, { smtpCapacity })).toThrow(
      expect.objectContaining({ code: 'invalid_config' }),
    );
  });

  it('enforces the same strict HTML, text, and canonical-size limits during capture and decoding', async () => {
    const output = {
      to: [TO],
      subject: 'é'.repeat(L.subjectBytes / 2),
      html: '🌱'.repeat(L.htmlBytes / 4),
      text: 'é'.repeat(L.textBytes / 2),
    };
    const prepare = vi.fn<typeof receipt.prepare>(() => output);
    const registry = createEmailTemplateRegistry({ receipt: { ...receipt, prepare } });
    const { snapshot } = await registry.prepare(SCOPE, sesCommand);
    expect(validateSnapshot(snapshot).snapshot).toEqual(snapshot);
    for (const update of [
      { subject: `${output.subject}x` },
      { subject: ' \t' },
      { html: `${output.html}x` },
      { html: '' },
      { html: '\ud800' },
      { html: '\n'.repeat(L.htmlBytes) },
      { text: `${output.text}x` },
      { text: '' },
      { text: '\udc00' },
      { text: undefined },
      { text: null },
    ]) {
      prepare.mockReturnValueOnce({ ...output, ...update } as SesHtmlPreparedFields);
      await expect(registry.prepare(SCOPE, sesCommand)).rejects.toMatchObject(badSnapshot);
      expect(() => validateSnapshot({ ...snapshot, ...update })).toThrow(badSnapshot);
    }
  });

  it('rejects named mailboxes in defaults, overrides, recipients, and frozen envelopes', async () => {
    const prepare = vi.fn<typeof receipt.prepare>(receipt.prepare);
    const registry = createEmailTemplateRegistry({ receipt: { ...receipt, prepare } });
    const { snapshot } = await registry.prepare(SCOPE, sesCommand);
    for (const field of ['from', 'replyTo'] as const) {
      expect(() => createEmailTemplateRegistry({ receipt: { ...receipt, defaults: { [field]: FROM } } })).toThrow(
        expect.objectContaining({ code: 'invalid_config' }),
      );
    }
    const namedRecipient = { address: 'other-recipient@example.invalid', name: 'Synthetic recipient' };
    for (const update of [
      { from: FROM },
      { replyTo: { ...replyTo, name: undefined } },
      { to: [namedRecipient] },
      { cc: [namedRecipient] },
      { bcc: [namedRecipient] },
      { to: [] },
      { cc: [TO] },
      { cc: Array.from({ length: L.recipients }, (_, index) => ({ address: `copy-${index}@example.invalid` })) },
    ]) {
      prepare.mockReturnValueOnce({ ...body, to: [TO], ...update } as SesHtmlPreparedFields);
      await expect(registry.prepare(SCOPE, sesCommand)).rejects.toMatchObject(badSnapshot);
      expect(() => validateSnapshot({ ...snapshot, envelope: { ...snapshot.envelope, ...update } })).toThrow(
        badSnapshot,
      );
    }
  });

  it('rejects mixed hosted fields, a content tag, sandbox snapshots, and SMTP capacity tags', async () => {
    const prepare = vi.fn<typeof receipt.prepare>(receipt.prepare);
    const registry = createEmailTemplateRegistry({ receipt: { ...receipt, prepare } });
    const { snapshot } = await registry.prepare(SCOPE, sesCommand);
    for (const key of ['parseData', 'templateId', 'data', 'values', 'contentKind']) {
      expect(() => createEmailTemplateRegistry({ receipt: { ...receipt, [key]: undefined } })).toThrow(
        expect.objectContaining({ code: 'invalid_config' }),
      );
      prepare.mockReturnValueOnce({ ...body, to: [TO], [key]: undefined });
      await expect(registry.prepare(SCOPE, sesCommand)).rejects.toMatchObject(badSnapshot);
      expect(() => validateSnapshot({ ...snapshot, [key]: undefined })).toThrow(badSnapshot);
    }
    expect(() => validateSnapshot({ ...snapshot, provider: { ...SES, mode: 'sandbox' } })).toThrow(badSnapshot);
    expect(() => validateSnapshot({ ...snapshot, provider: GRID })).toThrow(
      expect.objectContaining({ code: 'provider_mismatch' }),
    );
    const tagged = { ...snapshot, smtpCapacity };
    expect(() => validateSnapshot(tagged)).toThrow(badSnapshot);
    expect(() => validateSnapshot(tagged, readCapacityOption({ smtpCapacity }))).toThrow(
      expect.objectContaining({ code: 'provider_mismatch' }),
    );
  });
});

const sesAccepted = {
  outcome: 'accepted',
  retry: 'never',
  stage: 'http',
  reason: 'ses_accepted',
  providerMessageId: `0100017ee6522d80-${'a'.repeat(111)}`,
} as const satisfies ProviderResult;
const sesThrottled = {
  outcome: 'rejected',
  retry: 'safe_transient',
  stage: 'http',
  reason: 'ses_throttled',
  retryHint: { delayMs: 3_000, notBefore: NOW + 9_000 },
} as const satisfies ProviderResult;
const sesRejected = {
  outcome: 'rejected',
  retry: 'never',
  stage: 'http',
  reason: 'ses_rejected',
} as const satisfies ProviderResult;

describe('SES attempt evidence', () => {
  it('requires a bounded opaque ID only for acceptance and validates HTTP throttle hints', () => {
    const attemptId = fixtureId(2);
    const envelope = { from, to: [TO], cc: [], bcc: [] };
    const read = (value: unknown) => readProviderResult(value, SES, attemptId, envelope);
    const { providerMessageId, ...withoutId } = sesAccepted;
    expect(providerMessageId.length).toBe(128);
    for (const result of [sesAccepted, sesThrottled, sesRejected]) expect(read(result)).toEqual(result);
    const { retryHint, ...withoutHint } = sesThrottled;
    expect(read(withoutHint)).toEqual(withoutHint);
    expect(read({ ...withoutHint, retryHint: { delayMs: 0 } })).toMatchObject({ retryHint: { delayMs: 0 } });
    expect(read({ ...withoutHint, retryHint: { notBefore: retryHint.notBefore } })).toMatchObject({
      retryHint: { notBefore: retryHint.notBefore },
    });

    for (const id of [undefined, null, '', ' id', 'id\n', 'id@example.invalid', 'é', `${providerMessageId}a`]) {
      expect(() => read({ ...withoutId, providerMessageId: id })).toThrow(badCommand);
    }
    for (const hint of [
      {},
      { delayMs: -1 },
      { delayMs: 0.1 },
      { delayMs: 2 ** 53 },
      { notBefore: -1 },
      { notBefore: undefined },
      { retryAfter: 2 },
      null,
    ]) {
      expect(() => read({ ...withoutHint, retryHint: hint })).toThrow(badCommand);
    }
    for (const result of [
      withoutId,
      { ...sesAccepted, messageId: `<${attemptId}@email.invalid>` },
      { ...sesAccepted, recipients: [] },
      { ...sesAccepted, retryHint },
      { ...sesThrottled, providerMessageId },
      { ...sesThrottled, retry: 'never' },
      { ...sesRejected, retryHint },
      { ...sesRejected, stage: 'data' },
      { ...withoutId, reason: 'sendgrid_accepted' },
      { ...sesRejected, outcome: 'validated', reason: 'sendgrid_validated' },
      accepted(attemptId),
    ])
      expect(() => read(result)).toThrow(badCommand);
    for (const provider of [SMTP, GRID, SENDGRID]) {
      expect(() => readProviderResult(sesAccepted, provider, attemptId, envelope)).toThrow(badCommand);
    }
    expect(() =>
      readAttemptResult(sesAccepted, 'invalid_command', false, readCapacityOption({ smtpCapacity })),
    ).toThrow(badCommand);
  });

  it.each([sesAccepted, sesThrottled])(
    'checks phase and origin through the ledger and activity readers: $reason',
    async (result) => {
      const registry = createEmailTemplateRegistry({ receipt }, { clock: new ManualClock() });
      const command = await registry.prepare(SCOPE, sesCommand);
      const atNow = () => ({ now: NOW, revision: randomUUID() });
      const row = newJob(readStoreAdmission(SCOPE, { ...admission(SCOPE, NOW), command }), atNow());
      const replace = (decision: JobDecision<unknown> | null) => {
        if (decision?.write?.kind !== 'replace') throw new Error('Expected a replacement plan');
        return decision.write.next;
      };
      const claim = claimJob(row, readClaim(claimData()), atNow())!;
      const marked = replace(markJob(replace(claim), claim.value.fence, LIVE_LEASE, atNow()));
      expect(() => readFinish(finishData(claim.value, result, 'pre_handoff'))).toThrow(badCommand);

      const finished = finishJob(marked, readFinish(finishData(claim.value, result)), atNow())!;
      const stored = replace(finished);
      const decoded = readJobRecord(SCOPE, JSON.parse(JSON.stringify(stored)));
      expect(decoded.attempts[0]?.commit.result).toEqual(result);
      const permit = reserveJobProjection(decoded, atNow())!.value;
      const { activity, digest } = permit;
      expect(readStoredActivity(SCOPE, JSON.parse(JSON.stringify({ activity, digest })))).toEqual({ activity, digest });
      expect(activity.result).not.toHaveProperty('retryHint');
      if (result.reason === 'ses_throttled') {
        expect(finished.value).toMatchObject({ disposition: 'retry_scheduled', retryAt: result.retryHint.notBefore });
      } else {
        expect(activity.result).toEqual(result);
      }

      const unmarked = { ...activity };
      delete unmarked.handedOffAt;
      expect(() => readActivity(SCOPE, unmarked)).toThrow(badStore);
      const reason = result.reason === 'ses_accepted' ? 'sendgrid_accepted' : 'sendgrid_throttled';
      const wrongOrigin: typeof activity = { ...activity, result: { ...activity.result, reason } };
      expect(() => readActivity(SCOPE, wrongOrigin)).toThrow(badStore);
      const entry = decoded.attempts[0]!;
      const forged = {
        ...entry,
        commit: { ...entry.commit, reason, result: { ...result, reason } },
        digest: activityDigest(wrongOrigin),
      };
      expect(() => readJobRecord(SCOPE, { ...decoded, attempts: [forged] })).toThrow(badStore);
    },
  );
});
