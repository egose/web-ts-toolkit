import { beforeEach, describe, expect } from 'vitest';
import { createEmailRelay, createMemoryEmailStore } from '../../src';
import { CALL } from '../conformance/store-fixtures';
import { ManualClock } from '../unit/template-fixtures';
import { readyQueue, type LifecycleQueue } from './fixture';
import { lifecycleSesHtml, lifecycleSesLegacy } from './ses-html';

describe('memory SES queue', () => {
  let queue: LifecycleQueue;
  beforeEach(async () => {
    const store = createMemoryEmailStore();
    queue = await readyQueue({
      primary: store,
      peer: store,
      now: Date.now,
      async waitFor(target) {
        await expect.poll(Date.now, { timeout: 7_000, interval: 20 }).toBeGreaterThanOrEqual(target);
      },
    });
  });
  lifecycleSesHtml(() => queue);
});

lifecycleSesLegacy(async (staged) => {
  const clock = new ManualClock();
  clock.wall = staged.snapshot.preparedAt;
  const store = createMemoryEmailStore({ clock });
  await store.ready();
  const { scope } = staged;
  const relay = createEmailRelay({ scope, store });
  const { status, job } = await relay.enqueuePrepared(staged);
  expect(status).toBe('enqueued');

  clock.wall = staged.snapshot.expiresAt;
  await expect(store.expireNext(scope, CALL)).resolves.toMatchObject({ status: 'applied' });
  return { store, jobId: job.jobId };
});
