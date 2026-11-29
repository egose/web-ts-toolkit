import { createHash, randomUUID } from 'node:crypto';
import type { MongoMemoryReplSet } from 'mongodb-memory-server';
import type { mongo } from 'mongoose';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { createEmailAdmin, createEmailRelay, createEmailService, createEmailTemplateRegistry } from '../../src';
import { DEFAULT_RETENTION_POLICY, DEFAULT_RETRY_POLICY } from '../../src/constants';
import { expireJob, newJob } from '../../src/internal/job-transitions';
import { readCapacityOption } from '../../src/internal/smtp-capacity';
import { readStoreAdmission } from '../../src/internal/store-codecs';
import { createMongooseEmailStore, type MongooseEmailStoreOptions } from '../../src/mongoose';
import { jobBson } from '../../src/stores/mongoose/records';
import { activitySchema, jobSchema } from '../../src/stores/mongoose/schema';
import { capacity } from '../conformance/smtp-capacity-fixture';
import { A, CALL, claim, finishClaim, finishData, fixtureId, LIVE_LEASE } from '../conformance/store-fixtures';
import { readyQueue, type LifecycleQueue } from '../lifecycle/fixture';
import { lifecycleSesHtml, lifecycleSesLegacy, SES_COMMAND, sesTemplate } from '../lifecycle/ses-html';
import { ACTIVITIES, commandTrace, dbOf, DURABLE, fixture, JOBS, replicaSet, waitForTime } from './fixture';

const NAMES = { jobsCollection: 'ses_jobs', activitiesCollection: 'ses_activities' };
const ENABLED = { ...NAMES, enableSes: true } as const;
const SMTP_CAPACITY = capacity(100, fixtureId(1));

it('preserves the exact legacy V1 and SMTP-capacity catalog hashes and reuses V1 indexes for SES', () => {
  const hash = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex');
  expect(hash(jobSchema(JOBS))).toBe('cac4fe630bbb6b84b90d61edfe0109bc195ea6bc11cfdd1c216f1b169cb9567e');
  expect(hash(activitySchema(ACTIVITIES))).toBe('cfc99d8ac5b24de6c9b4d467bf682644336b27ea2d382f756a0185615d2bd167');
  const context = readCapacityOption({ smtpCapacity: SMTP_CAPACITY });
  expect(hash(jobSchema(JOBS, context))).toBe('3ea6a6d410dabbdc963a3560632fb5af92f83126417395798ec81d7da74cfd4d');
  expect(hash(activitySchema(ACTIVITIES, context))).toBe(
    '33f85e66c9d51e10ba7c34b3979e3201b9415e1c40692e60445dfd8736b6afb8',
  );
  for (const schema of [jobSchema, activitySchema]) {
    const legacy = schema('catalog');
    const ses = schema('catalog', undefined, true);
    expect(ses.indexes).toEqual(legacy.indexes);
    expect(ses.validator).not.toEqual(legacy.validator);
  }
});

describe('MongoDB SES pair', () => {
  let repl: MongoMemoryReplSet;
  let f: Awaited<ReturnType<typeof fixture>>;
  beforeAll(async () => {
    repl = await replicaSet(1);
  });
  beforeEach(async () => {
    f = await fixture(repl);
    expect(f.first.getClient()).not.toBe(f.second.getClient());
  });
  afterEach(async () => f?.close());
  afterAll(async () => repl?.stop());

  it('requires a literal opt-in and distinct explicit collection names disjoint from both defaults', async () => {
    const trace = commandTrace(f.first);
    try {
      for (const options of [
        { enableSes: true },
        { enableSes: true, jobsCollection: NAMES.jobsCollection },
        { enableSes: true, activitiesCollection: NAMES.activitiesCollection },
        { ...ENABLED, jobsCollection: undefined },
        { ...ENABLED, jobsCollection: JOBS },
        { ...ENABLED, jobsCollection: ACTIVITIES },
        { ...ENABLED, activitiesCollection: JOBS },
        { ...ENABLED, activitiesCollection: ACTIVITIES },
        { ...ENABLED, activitiesCollection: NAMES.jobsCollection },
        { ...ENABLED, enableSes: false },
        { ...ENABLED, enableSes: 'true' },
        { ...ENABLED, enableSes: undefined },
        { enableSes: true, smtpCapacity: SMTP_CAPACITY },
        { ...ENABLED, smtpCapacity: SMTP_CAPACITY },
      ]) {
        expect(() => createMongooseEmailStore(f.first, options as MongooseEmailStoreOptions)).toThrow(
          expect.objectContaining({ code: 'invalid_config' }),
        );
      }
      expect(trace.commands).toHaveLength(0);
      expect(await dbOf(f.second).listCollections().toArray()).toEqual([]);
    } finally {
      trace.close();
    }
  });

  it.each([
    { profile: 'SES', enableSes: true, member: 'jobs' },
    { profile: 'SES', enableSes: true, member: 'activities' },
    { profile: 'legacy', enableSes: false, member: 'jobs' },
    { profile: 'legacy', enableSes: false, member: 'activities' },
  ])('rejects the other profile on $profile $member alone and repairs only the matching pair', async (test) => {
    const db = dbOf(f.second);
    const jobs = jobSchema(NAMES.jobsCollection, undefined, test.enableSes);
    const activities = activitySchema(NAMES.activitiesCollection, undefined, test.enableSes);
    const existing = test.member === 'jobs' ? jobs : activities;
    await db.command({ create: existing.name, validator: existing.validator, writeConcern: DURABLE });
    const before = await db.listCollections().toArray();
    expect(before.map(({ name }) => name)).toEqual([existing.name]);
    const indexes = await db.collection(existing.name).indexes();
    expect(indexes.map(({ name }) => name)).toEqual(['_id_']);

    const wrong = createMongooseEmailStore(f.first, test.enableSes ? NAMES : ENABLED);
    const trace = commandTrace(f.first);
    try {
      await expect(wrong.ready()).rejects.toMatchObject({ code: 'store_incompatible' });
      expect(trace.commands.every(({ commandName }) => ['listCollections', 'listIndexes'].includes(commandName))).toBe(
        true,
      );
    } finally {
      trace.close();
    }
    await expect(wrong.findJob(A, fixtureId(1), CALL)).rejects.toMatchObject({ code: 'store_unavailable' });
    expect(await db.listCollections().toArray()).toEqual(before);
    expect(await db.collection(existing.name).indexes()).toEqual(indexes);

    const correct = test.enableSes ? ENABLED : NAMES;
    const first = createMongooseEmailStore(f.first, correct);
    const second = createMongooseEmailStore(f.second, correct);
    await Promise.all([first.ready(), second.ready()]);
    expect(await db.listCollections({ name: existing.name }).toArray()).toEqual(before);
    for (const schema of [jobs, activities]) {
      const [info] = await db.listCollections({ name: schema.name }).toArray();
      if (!info || !('options' in info)) throw new Error(`Expected complete catalog for ${schema.name}`);
      expect(info.options.validator).toEqual(schema.validator);
      expect((await db.collection(schema.name).indexes()).map(({ name }) => name).sort()).toEqual(
        ['_id_', ...schema.indexes.map(({ name }) => name)].sort(),
      );
    }
    await expect(wrong.ready()).rejects.toMatchObject({ code: 'store_incompatible' });
  });

  it('does not install missing jobs indexes when the SES activities catalog has an extra index', async () => {
    const db = dbOf(f.second);
    const jobs = jobSchema(NAMES.jobsCollection, undefined, true);
    const activities = activitySchema(NAMES.activitiesCollection, undefined, true);
    for (const schema of [jobs, activities]) {
      await db.command({ create: schema.name, validator: schema.validator, writeConcern: DURABLE });
    }
    await db.collection(activities.name).createIndex({ finishedAt: 1 }, { name: 'extra' });
    const before = await db.listCollections().toArray();
    const jobIndexes = await db.collection(jobs.name).indexes();
    const activityIndexes = await db.collection(activities.name).indexes();
    await expect(createMongooseEmailStore(f.first, ENABLED).ready()).rejects.toMatchObject({
      code: 'store_incompatible',
    });
    expect(await db.listCollections().toArray()).toEqual(before);
    expect(await db.collection(jobs.name).indexes()).toEqual(jobIndexes);
    expect(await db.collection(activities.name).indexes()).toEqual(activityIndexes);
  });

  it('picks exactly one profile when independent legacy and SES handles race to initialize the same fresh pair', async () => {
    const options = [NAMES, ENABLED] as const;
    const stores = [createMongooseEmailStore(f.first, options[0]), createMongooseEmailStore(f.second, options[1])];
    const results = await Promise.allSettled(stores.map((store) => store.ready()));
    expect(results.filter(({ status }) => status === 'fulfilled')).toHaveLength(1);
    expect(results.find(({ status }) => status === 'rejected')).toMatchObject({
      reason: { code: 'store_incompatible' },
    });
    const winner = options[results[0]?.status === 'fulfilled' ? 0 : 1];
    await expect(createMongooseEmailStore(f.second, winner).ready()).resolves.toBeUndefined();
  });

  it('rejects SES on the legacy insert path before I/O and contrasts both BSON validators on the server', async () => {
    const legacy = f.primary;
    const ses = createMongooseEmailStore(f.second, ENABLED);
    await legacy.ready();
    await ses.ready();
    const { receipt } = sesTemplate();
    const registry = createEmailTemplateRegistry({ receipt });
    const command = await registry.prepare(A, SES_COMMAND);
    const input = { command, jobId: fixtureId(1), retry: DEFAULT_RETRY_POLICY, retention: DEFAULT_RETENTION_POLICY };
    const trace = commandTrace(f.first);
    const clockTrace = commandTrace(f.first, 'admin');
    try {
      await expect(legacy.insert(A, input, CALL)).rejects.toMatchObject({ code: 'store_incompatible' });
      expect(trace.commands).toHaveLength(0);
      expect(clockTrace.commands).toHaveLength(0);
      const queue = { scope: A, store: legacy };
      const service = createEmailService({ ...queue, registry });
      await expect(service.enqueue(SES_COMMAND)).rejects.toMatchObject({ code: 'store_incompatible' });
      await expect(service.enqueuePrepared(command)).rejects.toMatchObject({ code: 'store_incompatible' });
      await expect(createEmailRelay(queue).enqueuePrepared(command)).rejects.toMatchObject({
        code: 'store_incompatible',
      });
      expect(trace.commands.map(({ commandName }) => commandName)).toEqual(['find', 'find', 'find']);
      expect(clockTrace.commands).toHaveLength(0);
    } finally {
      trace.close();
      clockTrace.close();
    }

    // Use normally persisted documents to isolate which physical provider refs the server allows.
    const { job } = await createEmailRelay({ scope: A, store: ses }).enqueuePrepared(command);
    const leased = await claim(ses, A);
    expect(leased.job.jobId).toBe(job.jobId);
    expect(await ses.markHandoff(A, leased.fence, LIVE_LEASE, CALL)).not.toBeNull();
    await finishClaim(
      ses,
      A,
      finishData(leased, {
        outcome: 'accepted',
        retry: 'never',
        stage: 'http',
        reason: 'ses_accepted',
        providerMessageId: 'fixture.catalog-ses',
      }),
    );
    const admin = createEmailAdmin({ scope: A, store: ses });
    expect(await admin.reconcile()).toMatchObject({ acknowledged: 1 });
    const db = dbOf(f.second);
    for (const [enabled, disabled] of [
      [NAMES.jobsCollection, JOBS],
      [NAMES.activitiesCollection, ACTIVITIES],
    ] as const) {
      const rows = db.collection<mongo.Document & { _id: string }>(enabled);
      const oldRows = db.collection<mongo.Document & { _id: string }>(disabled);
      const row = await rows.findOne({ jobId: job.jobId });
      if (!row) throw new Error(`Expected SES row in ${enabled}`);
      expect(row).toMatchObject({ version: 1, provider: SES_COMMAND.provider });
      await expect(oldRows.insertOne(row)).rejects.toMatchObject({ code: 121 });
      await expect(rows.updateOne({ _id: row._id }, { $set: { 'provider.mode': 'sandbox' } })).rejects.toMatchObject({
        code: 121,
      });
      expect(await rows.findOne({ _id: row._id })).toEqual(row);
      expect(await oldRows.countDocuments()).toBe(0);
    }
    await db
      .collection(NAMES.jobsCollection)
      .updateOne({ jobId: job.jobId }, { $set: { 'snapshot.html': 'changed' } }, { writeConcern: DURABLE });
    await expect(admin.getJob(job.jobId)).rejects.toMatchObject({ code: 'store_incompatible' });
  });

  describe('independently bound SES producer and worker handles', () => {
    let queue: LifecycleQueue;
    beforeEach(async () => {
      queue = await readyQueue({
        primary: createMongooseEmailStore(f.first, ENABLED),
        peer: createMongooseEmailStore(f.second, ENABLED),
        now: f.now,
        waitFor: (target) => waitForTime(f.second, target),
      });
    });
    lifecycleSesHtml(() => queue);

    lifecycleSesLegacy(async (command) => {
      const { scope, snapshot, fingerprint, snapshotHash } = command;
      const relay = createEmailRelay({ scope, store: queue.peer });
      await expect(relay.enqueuePrepared(command)).rejects.toMatchObject({ code: 'expired' });

      const jobId = randomUUID();
      const admission = readStoreAdmission(scope, {
        command,
        jobId,
        retry: DEFAULT_RETRY_POLICY,
        retention: DEFAULT_RETENTION_POLICY,
      });
      const queued = newJob(admission, { now: snapshot.preparedAt, revision: randomUUID() });
      const expired = expireJob(queued, { now: snapshot.expiresAt, revision: randomUUID() });
      if (expired?.write?.kind !== 'replace') throw new Error('Expected an expired legacy job');
      const rows = dbOf(f.first).collection<ReturnType<typeof jobBson>>(NAMES.jobsCollection);
      const row = jobBson(expired.write.next);
      expect((await rows.insertOne(row, { writeConcern: DURABLE })).acknowledged).toBe(true);
      const stored = await rows.findOne({ _id: row._id });
      expect(stored).toMatchObject({ version: 1, fingerprint, snapshotHash, snapshot });
      return { store: queue.peer, jobId };
    });
  });
});
