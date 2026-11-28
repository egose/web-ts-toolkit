import { expect, it, vi } from 'vitest';
import {
  createEmailAdmin,
  createEmailBatchAdmission,
  createEmailRelay,
  createEmailService,
  createEmailTemplateRegistry,
  defineSendGridHtmlTemplate,
  type PreparedEmailCommand,
} from '../../src';
import { A } from '../conformance/store-fixtures';
import { ENVELOPE, GRID_ID, HTML_CONTENT, PACKET, type commandFor, type Lifecycle } from './fixture';

function htmlCommand(command: ReturnType<typeof commandFor>) {
  const { provider } = command;
  if (provider.kind !== 'sendgrid') throw new Error('Expected a SendGrid fixture command');
  return { ...command, templateKey: 'customHtml' as const, provider };
}

export function lifecycleSendGridHtml(fixture: () => Lifecycle) {
  it('replays an ordinary SendGrid HTML enqueue after a definition change and retries the exact frozen bytes', async () => {
    const f = fixture();
    const s = await f.scenario('sendgrid', 'throttle_once');
    const { primary, peer } = f.queue;
    const command = htmlCommand(s.command);
    const insert = vi.fn(primary.insert);
    const { status, job } = await s.service({ ...primary, insert }).enqueue(command);
    expect(status).toBe('enqueued');
    expect(insert).toHaveBeenCalledOnce();
    const admitted = insert.mock.calls[0]![1].command;

    const prepareRevised = vi.fn(() => ({
      ...ENVELOPE,
      subject: 'Revised receipt',
      html: '<p>Revised HTML</p>',
      text: 'Revised fallback',
    }));
    const registry = createEmailTemplateRegistry({
      customHtml: defineSendGridHtmlTemplate({
        kind: 'sendgrid-html',
        revision: 'v2',
        parseInput: (value) => value,
        prepare: prepareRevised,
      }),
    });
    const service = createEmailService({ scope: A, store: peer, registry });
    const replay = { status: 'replayed', job };
    await expect(service.enqueue(command)).resolves.toEqual(replay);
    await expect(service.enqueue({ ...command, intent: { event: 'different-intent' } })).rejects.toMatchObject({
      code: 'idempotency_conflict',
    });
    expect(prepareRevised).not.toHaveBeenCalled();

    const revised = await registry.prepare(A, command);
    expect(revised.fingerprint).toBe(admitted.fingerprint);
    expect(revised.snapshotHash).not.toBe(admitted.snapshotHash);
    await expect(service.enqueuePrepared(revised)).resolves.toEqual(replay);
    s.wire.assertCount(0);

    const first = await s.worker().run({ limit: 1 });
    const firstId = first.items[0]!.attemptId!;
    expect(first).toMatchObject({
      items: [{ jobId: job.jobId, status: 'retry_scheduled' }],
      counts: { providerCalls: 1, submitted: 0, retryScheduled: 1 },
    });
    const throttled = await f.attempt(job.jobId, firstId);
    expect(throttled).toMatchObject({
      disposition: 'retry_scheduled',
      result: { outcome: 'rejected', retry: 'safe_transient', reason: 'sendgrid_throttled' },
    });
    const retryAt = throttled!.retryAt!;
    expect(retryAt).toBe(throttled!.finishedAt + 2_000);
    expect(await f.job(job.jobId)).toMatchObject({ state: 'queued', attemptCount: 1, nextAt: retryAt });
    const retryWorker = s.worker({ store: peer });
    expect(await retryWorker.run()).toMatchObject({ stop: 'idle', items: [] });
    s.wire.assertCount(1);

    await f.queue.waitFor(retryAt);
    const second = await retryWorker.run({ limit: 1 });
    const secondId = second.items[0]!.attemptId!;
    expect(secondId).not.toBe(firstId);
    expect(second).toMatchObject({
      items: [{ jobId: job.jobId, status: 'accepted' }],
      counts: { providerCalls: 1, submitted: 1, accepted: 1 },
    });
    await s.wire.assertSubmission(firstId, 0, 'html');
    await s.wire.assertSubmission(secondId, 1, 'html');
    s.wire.assertCount(2);
    expect(s.prepareHtml).toHaveBeenCalledOnce();
    expect(prepareRevised).toHaveBeenCalledOnce(); // Only the explicit staging call.

    const admin = createEmailAdmin({ scope: A, store: peer });
    const summary = await admin.getJob(job.jobId);
    expect(summary).toMatchObject({ version: 1, state: 'terminal', disposition: 'accepted', attemptCount: 2 });
    expect(await admin.reconcile({ limit: 2 })).toMatchObject({ acknowledged: 2 });
    const { items } = await admin.listActivities({ jobId: job.jobId });
    expect(items.map(({ attemptId, disposition }) => [attemptId, disposition])).toEqual([
      [secondId, 'accepted'],
      [firstId, 'retry_scheduled'],
    ]);
    expect(items[0]?.result).toMatchObject({ reason: 'sendgrid_accepted', providerMessageId: GRID_ID });
    const redacted = JSON.stringify([summary, items]);
    expect(redacted).not.toMatch(/"(?:snapshot|subject|html|text|envelope|attachments)":/);
    const { from, to, cc, bcc, replyTo } = ENVELOPE;
    for (const value of [
      ...Object.values(HTML_CONTENT),
      ...[from, ...to, ...cc, ...bcc, replyTo].map(({ address }) => address),
      PACKET.ref.filename,
      Buffer.from(PACKET.bytes).toString('base64'),
    ]) {
      expect(redacted).not.toContain(JSON.stringify(value).slice(1, -1));
    }
    expect(redacted).not.toContain(JSON.stringify([...PACKET.bytes]));
  });

  it.each(['relay', 'service'] as const)(
    'relays a JSON SendGrid HTML outbox through the %s and rejects changed content before lookup',
    async (entrypoint) => {
      const f = fixture();
      const s = await f.scenario('sandbox');
      const { primary, peer } = f.queue;
      const findAdmission = vi.fn(primary.findAdmission);
      const insert = vi.fn(primary.insert);
      const store = { ...primary, findAdmission, insert };
      const admission = entrypoint === 'relay' ? createEmailRelay({ scope: A, store }) : s.service(store);
      const outbox = JSON.stringify(await s.registry.prepare(A, htmlCommand(s.command)));
      const read = (): PreparedEmailCommand => JSON.parse(outbox);
      const { status, job } = await admission.enqueuePrepared(read());
      expect(status).toBe('enqueued');
      expect(await f.job(job.jobId)).toEqual(job);
      s.wire.assertCount(0);

      findAdmission.mockClear();
      // The key already exists, so a lookup before hash validation could incorrectly replay it.
      for (const field of ['subject', 'html', 'text'] as const) {
        const staged = read();
        await expect(
          admission.enqueuePrepared({ ...staged, snapshot: { ...staged.snapshot, [field]: 'Changed outbox content' } }),
        ).rejects.toMatchObject({ code: 'invalid_snapshot' });
      }
      expect(findAdmission).not.toHaveBeenCalled();

      const report = await s.worker({ store: peer }).run({ limit: 1 });
      const { attemptId } = report.items[0]!;
      expect(report).toMatchObject({
        items: [{ jobId: job.jobId, status: 'validated', providerInvoked: true }],
        counts: { providerCalls: 1, validated: 1, submitted: 0 },
      });
      expect(await f.attempt(job.jobId, attemptId!)).toMatchObject({
        disposition: 'validated',
        result: { outcome: 'validated', reason: 'sendgrid_validated' },
      });
      const retained = await f.job(job.jobId);
      expect(retained).toMatchObject({ state: 'terminal', disposition: 'validated', attemptCount: 1 });
      await expect(admission.enqueuePrepared(read())).resolves.toEqual({ status: 'replayed', job: retained });
      await s.wire.assertSubmission(attemptId!, 0, 'html');
      expect(insert).toHaveBeenCalledOnce();
      expect(s.prepareHtml).toHaveBeenCalledOnce();
      s.wire.assertCount(1);
    },
  );

  it('admits hosted and SendGrid HTML messages in a producer-only batch for the same live profile', async () => {
    const f = fixture();
    const s = await f.scenario('sendgrid');
    const { input, intent, provider } = htmlCommand(s.command);
    const common = { input, intent, provider };
    const batch = createEmailBatchAdmission({ service: s.service() });
    const result = await batch.enqueueBatch({
      batchId: 'mixed-sendgrid',
      items: [
        { itemId: 'html', command: { ...common, templateKey: 'customHtml' } },
        { itemId: 'hosted', command: { ...common, templateKey: 'remote' } },
      ],
    });
    expect(result).toMatchObject({
      items: [
        { itemId: 'html', status: 'enqueued', job: { template: { key: 'customHtml' }, provider } },
        { itemId: 'hosted', status: 'enqueued', job: { template: { key: 'remote' }, provider } },
      ],
      counts: { enqueued: 2, failed: 0 },
    });
    s.wire.assertCount(0);

    const delivered = await s.worker({ store: f.queue.peer }).run({ limit: 2, concurrency: 1 });
    expect(delivered.counts).toMatchObject({ providerCalls: 2, submitted: 2, accepted: 2 });
    const [htmlItem, hostedItem] = result.items;
    if (htmlItem?.status !== 'enqueued' || hostedItem?.status !== 'enqueued') {
      throw new Error('Expected both batch jobs');
    }
    expect(delivered.items.map(({ jobId }) => jobId)).toEqual(
      expect.arrayContaining([htmlItem.job.jobId, hostedItem.job.jobId]),
    );
    for (const [index, { jobId, attemptId }] of delivered.items.entries()) {
      await s.wire.assertSubmission(attemptId!, index, jobId === htmlItem.job.jobId ? 'html' : undefined);
    }
    expect(s.prepareHtml).toHaveBeenCalledOnce();
    expect(s.prepare).toHaveBeenCalledOnce();
    s.wire.assertCount(2);
  });

  it('keeps SendGrid HTML unknown after a truncated post-handoff response without another POST', async () => {
    const f = fixture();
    const s = await f.scenario('sendgrid', 'ambiguous');
    const { job } = await s.service().enqueue(htmlCommand(s.command));
    const report = await s.worker().run({ limit: 1 });
    const { attemptId } = report.items[0]!;
    expect(report).toMatchObject({
      items: [{ jobId: job.jobId, status: 'unknown', providerInvoked: true }],
      counts: { providerCalls: 1, unknown: 1, retryScheduled: 0, submitted: 0 },
    });
    const attempt = await f.attempt(job.jobId, attemptId!);
    expect(attempt).toMatchObject({
      disposition: 'unknown',
      handedOffAt: expect.any(Number),
      result: { outcome: 'unknown', retry: 'never', stage: 'http', reason: 'transport_uncertain' },
    });
    expect(attempt).not.toHaveProperty('retryAt');
    expect(await f.job(job.jobId)).toMatchObject({
      state: 'terminal',
      disposition: 'unknown',
      unknownOpen: true,
      attemptCount: 1,
    });
    expect(await s.worker({ store: f.queue.peer }).run()).toMatchObject({ stop: 'idle', items: [] });
    await s.wire.assertSubmission(attemptId!, 0, 'html');
    expect(s.prepareHtml).toHaveBeenCalledOnce();
    s.wire.assertCount(1);
  });
}
