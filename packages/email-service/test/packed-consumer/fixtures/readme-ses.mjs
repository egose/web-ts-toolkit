import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { createRequire } from 'node:module';
import { createMemoryEmailStore } from '@web-ts-toolkit/email-service';

const require = createRequire(import.meta.url);
const stages = [await import('./readme-build/readme-ses-html.mjs'), require('./readme-build/readme-ses-html.cjs')];
const workers =
  process.argv[2] === 'worker'
    ? [await import('./readme-build/readme-ses-worker.mjs'), require('./readme-build/readme-ses-worker.cjs')]
    : [];

for (const [index, { stageSesReceipt }] of stages.entries()) {
  const staged = await stageSesReceipt(42);
  assert.equal(staged.version, 1);
  assert.equal(staged.scope, 'example-app');
  assert.deepEqual(staged.key, { kind: 'single', idempotencyKey: 'receipt-42' });
  assert.match(staged.snapshotHash, /^[a-f0-9]{64}$/);
  const { snapshot } = staged;
  assert(Object.isFrozen(snapshot));
  assert.equal(snapshot.kind, 'ses');
  assert.deepEqual(snapshot.provider, { kind: 'ses', key: 'transactional-ses', mode: 'live' });
  assert.equal(snapshot.subject, 'Receipt for order 42');
  assert.equal(snapshot.html, '<p>Payment received for order <strong>42</strong>.</p>');
  assert.equal(snapshot.text, 'Payment received for order 42.');
  assert.deepEqual(snapshot.envelope.from, { address: 'billing@example.invalid' });
  assert.deepEqual(snapshot.envelope.to, [{ address: 'buyer@example.invalid' }]);
  for (const field of ['contentKind', 'templateId', 'data', 'values', 'smtpCapacity'])
    assert(!Object.hasOwn(snapshot, field));

  const recipe = workers[index];
  if (!recipe) continue;
  const store = createMemoryEmailStore();
  await store.ready();
  let credentialCalls = 0;
  const { provider, worker } = recipe.configureSesWorker(store, 'us-west-2', async () => {
    credentialCalls++;
    return { accessKeyId: 'SyntheticKey', secretAccessKey: 'synthetic-secret' };
  });
  try {
    assert.deepEqual(provider.ref, snapshot.provider);
    const prepared = provider.prepare({ jobId: randomUUID(), attemptId: randomUUID(), snapshot, attachments: [] });
    assert.equal(typeof prepared.submit, 'function');
  } finally {
    assert.equal((await worker.shutdown()).status, 'stopped');
  }
  assert.equal(credentialCalls, 0, 'config and preflight must not resolve credentials');
}
