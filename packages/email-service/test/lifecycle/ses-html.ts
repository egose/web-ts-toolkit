import { createHash } from 'node:crypto';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import {
  createEmailAdmin,
  createEmailBatchAdmission,
  createEmailRelay,
  createEmailService,
  createEmailTemplateRegistry,
  createEmailWorker,
  defineSesHtmlTemplate,
  type EmailProvider,
  type EmailStore,
  type EmailWorker,
  type EmailWorkerOptions,
  type PreparedEmailCommand,
  type SesSnapshot,
} from '../../src';
import { createSesProfile } from '../../src/providers/ses/profile';
import { traceLoopback, type CapturedPost } from '../conformance/https-fixture';
import { A, CALL, lostAck } from '../conformance/store-fixtures';
import {
  createSesTlsFixture,
  openSesLoopback,
  sesAttachment,
  sesResponse,
  SES_HOST,
  SES_IDENTITY,
  SES_OPTIONS,
  SES_PATH,
  SES_REGION,
} from '../ses/fixtures';
import { atBarrier, latch } from '../smtp/loopback';
import {
  command,
  LEGACY_SENDGRID_OUTBOX,
  LEGACY_SMTP_OUTBOX,
  local,
  remote,
  remoteCommand,
} from '../unit/template-fixtures';
import { ENVELOPE, HTML_CONTENT, SHORT_LEASE, type LifecycleQueue } from './fixture';

const ENVELOPE_SES = { ...ENVELOPE, from: { address: ENVELOPE.from.address } };
const PACKET = sesAttachment(Buffer.from([0, 255, 13, 10, 46, 16]), 'ses-packet.bin');
const CORRELATION = { trace: 'ses-local-only' };
const ID = 'fixture.ses-accepted.0001';
const PRIVATE_REPLY = 'Synthetic SES response diagnostic';
const ACCEPTED = { outcome: 'accepted', retry: 'never', stage: 'http', reason: 'ses_accepted', providerMessageId: ID };
const ONE = { limit: 1, maintenanceLimit: 0 } as const;
const SES_REF = { kind: 'ses', mode: 'live', key: SES_OPTIONS.key } as const;
export const SES_COMMAND = {
  templateKey: 'receipt',
  key: { kind: 'single', idempotencyKey: 'ses-receipt' },
  input: null,
  intent: { eventId: 'ses-fixture-event' },
  provider: SES_REF,
} as const;

export function sesTemplate() {
  const prepare = vi.fn(() => ({
    ...ENVELOPE_SES,
    ...HTML_CONTENT,
    attachments: [PACKET.ref],
    correlation: CORRELATION,
  }));
  const receipt = defineSesHtmlTemplate({
    kind: 'ses-html',
    revision: 'v1',
    parseInput(value) {
      if (value !== null) throw new Error('Expected null fixture input');
      return value;
    },
    prepare,
  });
  return { receipt, prepare };
}

function success({ socket }: CapturedPost) {
  socket.end(sesResponse(200, { MessageId: ID, diagnostic: PRIVATE_REPLY }));
}

function expectPost(post: CapturedPost, attemptId: string) {
  const { request, socket, body } = post;
  expect(socket.servername).toBe(SES_HOST);
  expect(request.method).toBe('POST');
  expect(request.url).toBe(SES_PATH);
  expect(request.headers).toMatchObject({
    host: SES_HOST,
    'amz-sdk-request': 'attempt=1; max=1',
    'x-amz-content-sha256': createHash('sha256').update(body).digest('hex'),
    authorization: expect.stringContaining(`/${SES_REGION}/ses/aws4_request, SignedHeaders=`),
  });
  const { from, to, cc, bcc, replyTo } = ENVELOPE_SES;
  expect(JSON.parse(body.toString('utf8'))).toEqual({
    FromEmailAddress: from.address,
    Destination: {
      ToAddresses: to.map(({ address }) => address),
      CcAddresses: cc.map(({ address }) => address),
      BccAddresses: bcc.map(({ address }) => address),
    },
    ReplyToAddresses: [replyTo.address],
    Content: {
      Simple: {
        Subject: { Data: HTML_CONTENT.subject, Charset: 'UTF-8' },
        Body: {
          Html: { Data: HTML_CONTENT.html, Charset: 'UTF-8' },
          Text: { Data: HTML_CONTENT.text, Charset: 'UTF-8' },
        },
        Attachments: [
          {
            FileName: PACKET.ref.filename,
            ContentType: PACKET.ref.contentType,
            RawContent: Buffer.from(PACKET.bytes).toString('base64'),
            ContentDisposition: 'ATTACHMENT',
            ContentTransferEncoding: 'BASE64',
          },
        ],
      },
    },
    EmailTags: [{ Name: 'email-service-attempt-id', Value: attemptId }],
  });
}

function expectRedacted(...views: unknown[]) {
  const serialized = JSON.stringify(views);
  expect(serialized).not.toMatch(/"(?:snapshot|subject|html|text|envelope|attachments|recipients|messageId)":/);
  const { from, to, cc, bcc, replyTo } = ENVELOPE_SES;
  for (const value of [
    ...Object.values(HTML_CONTENT),
    ...[from, ...to, ...cc, ...bcc, replyTo].map(({ address }) => address),
    PACKET.ref.filename,
    PACKET.ref.id,
    Buffer.from(PACKET.bytes).toString('base64'),
    PRIVATE_REPLY,
    ...Object.values(SES_IDENTITY),
  ]) {
    expect(serialized).not.toContain(JSON.stringify(value).slice(1, -1));
  }
  expect(serialized).not.toContain(JSON.stringify([...PACKET.bytes]));
}

export function lifecycleSesHtml(fixture: () => LifecycleQueue) {
  describe('SES HTML lifecycle', () => {
    let tls: ReturnType<typeof createSesTlsFixture>;
    const workers: EmailWorker[] = [];
    const servers: Awaited<ReturnType<typeof openSesLoopback>>[] = [];
    beforeAll(() => {
      tls = createSesTlsFixture();
    });
    afterEach(async () => {
      try {
        await Promise.all(workers.splice(0).map((worker) => worker.shutdown()));
      } finally {
        await Promise.all(servers.splice(0).map((server) => server.close()));
      }
    });
    afterAll(() => tls?.close());

    async function openWire(respond: (post: CapturedPost, ordinal: number) => void = success, key = SES_OPTIONS.key) {
      let ordinal = 0;
      const server = await openSesLoopback(tls, (post) => respond(post, ++ordinal));
      servers.push(server);
      const trace = traceLoopback(server.port, tls.ca);
      return {
        provider: createSesProfile({ ...SES_OPTIONS, key }, trace.io),
        posts: server.posts,
        assertCount(count: number) {
          expect(trace.dns.names).toEqual(Array<string>(count * 2).fill(SES_HOST));
          expect(trace.dials).toHaveLength(count);
          expect(trace.requests).toHaveLength(count);
          expect(server.peers).toHaveLength(count);
          expect(server.posts).toHaveLength(count);
        },
      };
    }

    function worker(store: EmailStore, provider: EmailProvider<SesSnapshot>, limits?: EmailWorkerOptions['limits']) {
      const resolve = vi.fn(() => ({ status: 'found' as const, bytes: Buffer.from(PACKET.bytes) }));
      const runner = createEmailWorker({
        scope: A,
        store,
        providers: [provider],
        attachmentResolvers: { [PACKET.ref.resolverKey]: resolve },
        limits: { ...limits, maxConcurrency: 1 },
      });
      workers.push(runner);
      return { runner, resolve };
    }

    it('admits and replays SMTP, SendGrid and SES together in a producer-only batch', async () => {
      const { primary, peer } = fixture();
      const { receipt, prepare } = sesTemplate();
      const prepareSmtp = vi.fn(local.prepare);
      const prepareSendGrid = vi.fn(remote.prepare);
      const registry = createEmailTemplateRegistry({
        receipt,
        local: { ...local, prepare: prepareSmtp },
        remote: { ...remote, prepare: prepareSendGrid },
      });
      const batch = (store: EmailStore) =>
        createEmailBatchAdmission({ service: createEmailService({ scope: A, store, registry }) });
      const input = {
        batchId: 'mixed-ses',
        items: [
          {
            itemId: 'smtp',
            command: { templateKey: 'local', provider: command.provider, intent: command.intent, input: command.input },
          },
          {
            itemId: 'sendgrid',
            command: {
              templateKey: 'remote',
              provider: remoteCommand.provider,
              intent: remoteCommand.intent,
              input: remoteCommand.input,
            },
          },
          {
            itemId: 'ses',
            command: {
              templateKey: 'receipt',
              provider: SES_REF,
              intent: SES_COMMAND.intent,
              input: SES_COMMAND.input,
            },
          },
        ],
      } as const;
      const admitted = await batch(primary).enqueueBatch(input);
      expect(admitted.counts).toMatchObject({ enqueued: 3, failed: 0 });
      const replay = await batch(peer).enqueueBatch(input);
      expect(replay.counts).toMatchObject({ replayed: 3, enqueued: 0, failed: 0 });
      for (const [index, item] of input.items.entries()) {
        expect(admitted.items[index]).toMatchObject({
          itemId: item.itemId,
          status: 'enqueued',
          job: { state: 'queued', provider: item.command.provider, attemptCount: 0 },
        });
        expect(replay.items[index]).toEqual({ ...admitted.items[index], status: 'replayed' });
      }
      for (const prepareFields of [prepare, prepareSmtp, prepareSendGrid]) expect(prepareFields).toHaveBeenCalledOnce();
    });

    it.each(['relay', 'service'] as const)(
      'admits a JSON outbox through the %s and rejects stale hashes before the replay lookup',
      async (entrypoint) => {
        const { primary, peer } = fixture();
        const { receipt, prepare } = sesTemplate();
        const registry = createEmailTemplateRegistry({ receipt });
        const outbox = JSON.stringify(await registry.prepare(A, SES_COMMAND));
        const read = (): PreparedEmailCommand => JSON.parse(outbox);
        const findAdmission = vi.fn(primary.findAdmission);
        const insert = vi.fn(primary.insert);
        const queue = { scope: A, store: { ...primary, findAdmission, insert } };
        const admission = entrypoint === 'relay' ? createEmailRelay(queue) : createEmailService({ ...queue, registry });
        const wire = await openWire();
        const { status, job } = await admission.enqueuePrepared(read());
        expect(status).toBe('enqueued');
        expect(await peer.findJob(A, job.jobId, CALL)).toEqual(job);
        wire.assertCount(0);

        findAdmission.mockClear();
        const staged = read();
        if (staged.snapshot.kind !== 'ses') throw new Error('Expected a SES outbox');
        const { snapshot } = staged;
        for (const patch of [
          { fingerprint: '0'.repeat(64) },
          { snapshotHash: '0'.repeat(64) },
          { snapshot: { ...snapshot, html: '<p>Changed outbox content</p>' } },
          { snapshot: { ...snapshot, attachments: [{ ...PACKET.ref, id: 'different-packet' }] } },
        ]) {
          await expect(admission.enqueuePrepared({ ...staged, ...patch })).rejects.toMatchObject({
            code: 'invalid_snapshot',
          });
        }
        expect(findAdmission).not.toHaveBeenCalled();

        const report = await worker(peer, wire.provider).runner.run(ONE);
        const { attemptId } = report.items[0]!;
        expect(report).toMatchObject({
          items: [{ jobId: job.jobId, status: 'accepted', providerInvoked: true }],
          counts: { providerCalls: 1, accepted: 1, submitted: 1 },
        });
        const terminal = await peer.findJob(A, job.jobId, CALL);
        expect(terminal).toMatchObject({ state: 'terminal', disposition: 'accepted' });
        await expect(admission.enqueuePrepared(read())).resolves.toEqual({ status: 'replayed', job: terminal });
        expect(insert).toHaveBeenCalledOnce();
        expect(prepare).toHaveBeenCalledOnce();
        wire.assertCount(1);
        expectPost(wire.posts[0]!, attemptId!);
      },
    );

    it('retries a real SES throttle once, then projects and retains redacted evidence after payload cleanup', async () => {
      const { primary, peer, waitFor } = fixture();
      const { receipt, prepare } = sesTemplate();
      const registry = createEmailTemplateRegistry({ receipt });
      const wire = await openWire((post, ordinal) => {
        if (ordinal === 1) {
          post.socket.end(
            sesResponse(429, { code: 'TooManyRequestsException', message: PRIVATE_REPLY }, ['Retry-After: 2']),
          );
        } else success(post);
      });
      const insert = vi.fn(primary.insert);
      const service = createEmailService({
        scope: A,
        store: { ...primary, insert },
        registry,
        retry: { maxAttempts: 2, baseDelayMs: 100, maxDelayMs: 100 },
        retention: { payloadMs: 0 },
      });
      const { status, job } = await service.enqueue(SES_COMMAND);
      expect(status).toBe('enqueued');
      expect(insert).toHaveBeenCalledOnce();
      const staged = insert.mock.calls[0]![1].command;
      expect(staged.snapshot.provider).toEqual(SES_REF);
      wire.assertCount(0);

      const recorded = latch<void>();
      const acknowledge = latch<void>();
      const markHandoff: EmailStore['markHandoff'] = async (...args) => {
        const grant = await peer.markHandoff(...args);
        if (grant) {
          recorded.release();
          await acknowledge.reached;
        }
        return grant;
      };
      const first = worker({ ...peer, markHandoff }, wire.provider);
      const pending = first.runner.run(ONE);
      try {
        await atBarrier(recorded.reached, 'the durable SES handoff before its acknowledgement');
        expect(await primary.findJob(A, job.jobId, CALL)).toMatchObject({ phase: 'handed_off', attemptCount: 1 });
        wire.assertCount(0);
      } finally {
        acknowledge.release();
      }
      const throttled = await pending;
      const firstId = throttled.items[0]!.attemptId!;
      expect(throttled).toMatchObject({
        items: [{ jobId: job.jobId, status: 'retry_scheduled', providerInvoked: true }],
        counts: { providerCalls: 1, submitted: 0, retryScheduled: 1 },
      });
      const firstCommit = await primary.findAttempt(A, job.jobId, firstId, CALL);
      const throttleEvidence = { outcome: 'rejected', retry: 'safe_transient', stage: 'http', reason: 'ses_throttled' };
      expect(firstCommit).toMatchObject({
        ordinal: 1,
        disposition: 'retry_scheduled',
        result: { ...throttleEvidence, retryHint: { delayMs: 2_000 } },
      });
      const retryAt = firstCommit!.retryAt!;
      expect(retryAt).toBe(firstCommit!.finishedAt + 2_000);
      expect(await primary.findJob(A, job.jobId, CALL)).toMatchObject({ state: 'queued', nextAt: retryAt });

      // Only the independent retry worker claims after the store's recorded floor. It has no registry.
      const retry = worker(primary, wire.provider);
      expect(await retry.runner.run(ONE)).toMatchObject({ stop: 'idle', items: [] });
      wire.assertCount(1);
      await waitFor(retryAt);
      const accepted = await retry.runner.run(ONE);
      const secondId = accepted.items[0]!.attemptId!;
      expect(secondId).not.toBe(firstId);
      expect(accepted).toMatchObject({
        items: [{ jobId: job.jobId, status: 'accepted', providerInvoked: true }],
        counts: { providerCalls: 1, submitted: 1, accepted: 1, retryScheduled: 0 },
      });
      expect(await first.runner.run(ONE)).toMatchObject({ stop: 'idle', items: [] });
      wire.assertCount(2);
      expectPost(wire.posts[0]!, firstId);
      expectPost(wire.posts[1]!, secondId);
      expect(wire.posts[1]!.body.toString('utf8').replace(secondId, firstId)).toBe(
        wire.posts[0]!.body.toString('utf8'),
      );
      expect(first.resolve).toHaveBeenCalledOnce();
      expect(retry.resolve).toHaveBeenCalledOnce();
      expect(prepare).toHaveBeenCalledOnce();

      const admin = createEmailAdmin({ scope: A, store: peer });
      const secondCommit = await peer.findAttempt(A, job.jobId, secondId, CALL);
      expect(secondCommit).toMatchObject({ ordinal: 2, disposition: 'accepted', handedOffAt: expect.any(Number) });
      expect(secondCommit?.result).toEqual(ACCEPTED);
      expect(await admin.cleanup()).toMatchObject({ payloadsPruned: 0, stop: 'idle' });
      expect(await admin.reconcile()).toMatchObject({ acknowledged: 2, stop: 'idle' });
      const history = await admin.listActivities({ jobId: job.jobId });
      expect(history.items).toMatchObject([
        { version: 1, attemptId: secondId, provider: SES_REF, disposition: 'accepted' },
        { version: 1, attemptId: firstId, provider: SES_REF, disposition: 'retry_scheduled' },
      ]);
      expect(history.items.map(({ result }) => result)).toEqual([ACCEPTED, throttleEvidence]);
      expect(await admin.cleanup()).toMatchObject({ payloadsPruned: 1, jobsPurged: 0, stop: 'idle' });
      expect(await admin.listActivities({ jobId: job.jobId })).toEqual(history);
      expect(await peer.findAttempt(A, job.jobId, firstId, CALL)).toEqual(firstCommit);
      expect(await peer.findAttempt(A, job.jobId, secondId, CALL)).toEqual(secondCommit);
      const retained = await admin.getJob(job.jobId);
      expect(retained).toMatchObject({
        version: 1,
        state: 'terminal',
        disposition: 'accepted',
        attemptCount: 2,
        latestAttempt: { attemptId: secondId, reason: 'ses_accepted' },
      });
      expect(await peer.findAdmission(A, staged.key, CALL)).toEqual({ fingerprint: staged.fingerprint, job: retained });
      await expect(createEmailRelay({ scope: A, store: peer }).enqueuePrepared(staged)).resolves.toEqual({
        status: 'replayed',
        job: retained,
      });
      expectRedacted(retained, history, firstCommit, secondCommit, throttled, accepted);
      wire.assertCount(2);
    });

    it.each(['dropped acknowledgement', '5xx'] as const)(
      'holds SES unknown after a %s with no second POST',
      async (failure) => {
        const { primary, peer } = fixture();
        const { receipt } = sesTemplate();
        const registry = createEmailTemplateRegistry({ receipt });
        const wire = await openWire(({ socket }) => {
          if (failure === 'dropped acknowledgement') socket.destroy();
          else socket.end(sesResponse(503, { code: 'ServiceUnavailableException', message: PRIVATE_REPLY }));
        });
        const { job } = await createEmailService({ scope: A, store: primary, registry }).enqueue(SES_COMMAND);
        const report = await worker(peer, wire.provider).runner.run(ONE);
        const { attemptId } = report.items[0]!;
        expect(report).toMatchObject({
          items: [{ jobId: job.jobId, status: 'unknown', providerInvoked: true }],
          counts: { providerCalls: 1, unknown: 1, retryScheduled: 0, submitted: 0 },
        });
        const commit = await primary.findAttempt(A, job.jobId, attemptId!, CALL);
        const evidence = { outcome: 'unknown', retry: 'never', stage: 'http', reason: 'transport_uncertain' };
        expect(commit).toMatchObject({ disposition: 'unknown', handedOffAt: expect.any(Number) });
        expect(commit?.result).toEqual(evidence);
        expect(commit).not.toHaveProperty('retryAt');
        const admin = createEmailAdmin({ scope: A, store: primary });
        const held = await admin.getJob(job.jobId);
        expect(held).toMatchObject({ state: 'terminal', disposition: 'unknown', unknownOpen: true, attemptCount: 1 });
        expect(await worker(primary, wire.provider).runner.run()).toMatchObject({ stop: 'idle', items: [] });
        expect(await admin.reconcile()).toMatchObject({ acknowledged: 1 });
        const history = await admin.listActivities({ jobId: job.jobId });
        expect(history.items).toMatchObject([
          { attemptId, provider: SES_REF, disposition: 'unknown', result: evidence },
        ]);
        expectRedacted(held, history, commit, report);
        wire.assertCount(1);
        expectPost(wire.posts[0]!, attemptId!);
      },
    );

    it('recovers an expired post-handoff lease after lost finish with no second POST', async () => {
      const { primary, peer, waitFor } = fixture();
      const { receipt } = sesTemplate();
      const registry = createEmailTemplateRegistry({ receipt });
      const wire = await openWire();
      const { job } = await createEmailService({ scope: A, store: primary, registry }).enqueue(SES_COMMAND);
      const markHandoff = vi.fn(peer.markHandoff);
      const finish = vi.fn<EmailStore['finish']>((...args) => lostAck('before_commit', () => peer.finish(...args)));
      const report = await worker({ ...peer, markHandoff, finish }, wire.provider, SHORT_LEASE).runner.run(ONE);
      const request = finish.mock.calls[0]![1];
      const { attemptId } = request.fence;
      expect(request.result).toEqual(ACCEPTED);
      expect(report).toMatchObject({
        stop: 'store_error',
        items: [{ jobId: job.jobId, attemptId, status: 'unconfirmed', providerInvoked: true }],
        counts: { providerCalls: 1, persistenceFailures: 2, submitted: 0, unconfirmed: 1 },
      });
      expect(finish).toHaveBeenCalledTimes(2);
      expect(finish.mock.calls[1]![1]).toBe(request);
      expect(await primary.findAttempt(A, job.jobId, attemptId, CALL)).toBeNull();
      expect(await primary.findJob(A, job.jobId, CALL)).toMatchObject({ phase: 'handed_off', attemptCount: 1 });
      wire.assertCount(1);
      expectPost(wire.posts[0]!, attemptId);

      const grant = await markHandoff.mock.results[0]!.value;
      if (!grant) throw new Error('Expected an acknowledged handoff');
      await waitFor(grant.leaseEndsAt);
      const successor = worker(primary, wire.provider).runner;
      expect(await successor.run()).toMatchObject({
        items: [{ operation: 'recover', jobId: job.jobId, attemptId, status: 'unknown', providerInvoked: false }],
        counts: { recovered: 1, providerCalls: 0, submitted: 0, retryScheduled: 0 },
      });
      const winner = await peer.findAttempt(A, job.jobId, attemptId, CALL);
      expect(winner).toMatchObject({
        disposition: 'unknown',
        handedOffAt: grant.handoffAt,
        result: { outcome: 'unknown', retry: 'never', reason: 'post_handoff_lease_expired' },
      });
      expect(winner?.operationId).not.toBe(request.operationId);
      expect(await peer.finish(A, request, CALL)).toBeNull();
      expect(await peer.findAttempt(A, job.jobId, attemptId, CALL)).toEqual(winner);
      expect(await peer.findJob(A, job.jobId, CALL)).toMatchObject({
        state: 'terminal',
        disposition: 'unknown',
        unknownOpen: true,
        attemptCount: 1,
      });
      expect(await successor.run()).toMatchObject({ stop: 'idle', items: [] });
      wire.assertCount(1);
    });

    it('fails pre-handoff when the frozen SES profile is unavailable', async () => {
      const { primary, peer } = fixture();
      const { receipt } = sesTemplate();
      const registry = createEmailTemplateRegistry({ receipt });
      const wire = await openWire(success, 'another-ses-route');
      const { job } = await createEmailService({ scope: A, store: primary, registry }).enqueue(SES_COMMAND);
      const markHandoff = vi.fn(peer.markHandoff);
      const { runner, resolve } = worker({ ...peer, markHandoff }, wire.provider);
      const report = await runner.run(ONE);
      const { attemptId } = report.items[0]!;
      expect(report).toMatchObject({
        items: [{ jobId: job.jobId, status: 'failed', reason: 'profile_unavailable', providerInvoked: false }],
        counts: { providerCalls: 0, failed: 1, submitted: 0, retryScheduled: 0 },
      });
      expect(resolve).not.toHaveBeenCalled();
      expect(markHandoff).not.toHaveBeenCalled();
      const commit = await primary.findAttempt(A, job.jobId, attemptId!, CALL);
      expect(commit?.result).toEqual({
        outcome: 'unsubmitted',
        retry: 'never',
        stage: 'pre_handoff',
        reason: 'profile_unavailable',
      });
      expect(commit).not.toHaveProperty('handedOffAt');
      expect(await primary.findJob(A, job.jobId, CALL)).toMatchObject({
        state: 'terminal',
        disposition: 'failed',
        attemptCount: 1,
      });
      expect(await runner.run()).toMatchObject({ stop: 'idle', items: [] });
      wire.assertCount(0);
    });
  });
}

export function lifecycleSesLegacy(
  seedRetained: (staged: PreparedEmailCommand) => Promise<{ store: EmailStore; jobId: string }>,
) {
  it.each([
    { kind: 'SMTP', outbox: LEGACY_SMTP_OUTBOX, original: command },
    { kind: 'SendGrid', outbox: LEGACY_SENDGRID_OUTBOX, original: remoteCommand },
  ])('replays an old retained $kind V1 row using the original fingerprint and snapshot hash', async (test) => {
    const staged: PreparedEmailCommand = JSON.parse(JSON.stringify(test.outbox));
    const { scope, key, fingerprint } = staged;
    const { store, jobId } = await seedRetained(staged);
    const found = await store.findAdmission(scope, key, CALL);
    expect(found).toMatchObject({ fingerprint, job: { version: 1, jobId, state: 'terminal', disposition: 'expired' } });
    const prepareSmtp = vi.fn(local.prepare);
    const prepareSendGrid = vi.fn(remote.prepare);
    const registry = createEmailTemplateRegistry({
      local: { ...local, prepare: prepareSmtp },
      remote: { ...remote, prepare: prepareSendGrid },
    });
    const service = createEmailService({ scope, store, registry });
    const relay = createEmailRelay({ scope, store });
    const replay = { status: 'replayed', job: found?.job };
    await expect(service.enqueue(test.original)).resolves.toEqual(replay);
    await expect(service.enqueuePrepared(staged)).resolves.toEqual(replay);
    await expect(relay.enqueuePrepared(staged)).resolves.toEqual(replay);
    expect(prepareSmtp).not.toHaveBeenCalled();
    expect(prepareSendGrid).not.toHaveBeenCalled();
  });
}
