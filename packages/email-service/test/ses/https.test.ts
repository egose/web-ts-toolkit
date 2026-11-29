import { createHash, createHmac } from 'node:crypto';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setImmediate } from 'node:timers/promises';
import { createServer as createTlsServer } from 'node:tls';
import { SendEmailCommand } from '@aws-sdk/client-sesv2';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import {
  createEmailService,
  createEmailTemplateRegistry,
  createEmailWorker,
  createMemoryEmailStore,
  defineSesHtmlTemplate,
  type EmailClock,
  type EmailStore,
  type ProviderCall,
  type ProviderSubmission,
  type SesSnapshot,
} from '../../src';
import { HTTPS_RESPONSE_MAX_BYTES, MESSAGE_LIMITS, SES_REQUEST_MAX_BYTES } from '../../src/constants';
import type { HttpsResolver } from '../../src/providers/https';
import { createSesProfile } from '../../src/providers/ses/profile';
import { createSesProvider, type SesProviderOptions } from '../../src/ses';
import {
  call,
  fixedResponse,
  listen,
  responseHead,
  traceLoopback,
  type CapturedPost,
} from '../conformance/https-fixture';
import { atBarrier, latch } from '../smtp/loopback';
import { createSmtpTlsFixture } from '../smtp/tls-fixture';
import {
  createSesTlsFixture,
  openSesLoopback,
  sesAttachment,
  sesResponse,
  sesSubmission,
  SES_HOST,
  SES_IDENTITY,
  SES_OPTIONS,
  SES_PATH,
  SES_REGION,
} from './fixtures';

const ID = '010001-demo.0001';
const ACCEPTED = { outcome: 'accepted', retry: 'never', stage: 'http', reason: 'ses_accepted', providerMessageId: ID };
const THROTTLED = { outcome: 'rejected', retry: 'safe_transient', stage: 'http', reason: 'ses_throttled' };
const REJECTED = { outcome: 'rejected', retry: 'never', stage: 'http', reason: 'ses_rejected' };
const UNKNOWN = { outcome: 'unknown', retry: 'never', stage: 'http', reason: 'transport_uncertain' };
const CONFIGURATION = { outcome: 'unsubmitted', retry: 'never', stage: 'connect', reason: 'provider_configuration' };
const NOT_TRANSMITTED = {
  outcome: 'unsubmitted',
  retry: 'safe_transient',
  stage: 'connect',
  reason: 'not_transmitted',
};
const SUCCESS = sesResponse(200, { MessageId: ID });
const THROTTLE = sesResponse(429, { code: 'TooManyRequestsException' });

let tls: ReturnType<typeof createSesTlsFixture>;
let wrongName: typeof tls;
const servers: { close(): Promise<void> }[] = [];

beforeAll(() => {
  tls = createSesTlsFixture();
  wrongName = createSmtpTlsFixture();
});
afterEach(async () => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  for (const server of servers.splice(0)) await server.close();
});
afterAll(() => {
  wrongName?.close();
  tls?.close();
});

async function loopback(onPost?: Parameters<typeof openSesLoopback>[1], fixture = tls) {
  const server = await openSesLoopback(fixture, onPost);
  servers.push(server);
  return server;
}

async function expectClosed(
  server: Awaited<ReturnType<typeof listen>>,
  trace: ReturnType<typeof traceLoopback>,
  count = 1,
) {
  expect(server.peers).toHaveLength(count);
  expect(trace.closedSockets.size).toBe(count);
  for (const handle of [...trace.sockets, ...trace.requestObjects, ...trace.responseObjects]) {
    expect(handle.destroyed).toBe(true);
  }
  await Promise.all(server.peers.map(({ closed }) => closed));
}

async function respond(write: (post: CapturedPost) => void) {
  const server = await loopback(write);
  const trace = traceLoopback(server.port, tls.ca);
  const result = await createSesProfile(SES_OPTIONS, trace.io).prepare(sesSubmission()).submit(call());
  expect(trace.requests).toHaveLength(1);
  expect(server.posts).toHaveLength(1);
  await expectClosed(server, trace);
  return result;
}

function reply(raw: string | Buffer) {
  return respond(({ socket }) => socket.end(raw));
}

function signDigest(secret: string | Buffer, data: string): Buffer {
  return createHmac('sha256', secret).update(data).digest();
}

/** Recompute the signature from the received HTTPS bytes independently of the SDK and adapter. */
function expectSigned(
  { request, body, socket, protocol }: CapturedPost,
  identity: SesProviderOptions['credentials'] = SES_IDENTITY,
) {
  if (typeof identity === 'function') throw new Error('Expected a fixture identity.');
  expect(socket.servername).toBe(SES_HOST);
  expect(socket.alpnProtocol).toBe('http/1.1');
  expect(['TLSv1.2', 'TLSv1.3']).toContain(protocol);
  expect(request.method).toBe('POST');
  expect(request.url).toBe(SES_PATH);
  const headers = request.headers;
  const hash = createHash('sha256').update(body).digest('hex');
  expect(headers).toMatchObject({
    host: SES_HOST,
    'content-length': String(body.length),
    'content-type': 'application/json',
    'x-amz-content-sha256': hash,
    'amz-sdk-request': 'attempt=1; max=1',
    'accept-encoding': 'identity',
    connection: 'close',
  });
  expect(headers['x-amz-security-token']).toBe(identity.sessionToken);
  const date = headers['x-amz-date'] as string;
  expect(date).toMatch(/^\d{8}T\d{6}Z$/);
  const signedNames = [
    'amz-sdk-invocation-id',
    'amz-sdk-request',
    'content-length',
    'content-type',
    'host',
    'x-amz-content-sha256',
    'x-amz-date',
    ...(identity.sessionToken ? ['x-amz-security-token'] : []),
  ];
  expect(Object.keys(headers).sort()).toEqual(
    [...signedNames, 'authorization', 'accept-encoding', 'connection'].sort(),
  );
  const canonicalHeaders = signedNames.map((name) => `${name}:${headers[name]}\n`).join('');
  const signed = signedNames.join(';');
  const canonical = [request.method, request.url, '', canonicalHeaders, signed, hash].join('\n');
  const canonicalHash = createHash('sha256').update(canonical).digest('hex');
  const signingDate = date.slice(0, 8);
  const scope = `${signingDate}/${SES_REGION}/ses/aws4_request`;
  const datedKey = signDigest(`AWS4${identity.secretAccessKey}`, signingDate);
  const regionKey = signDigest(datedKey, SES_REGION);
  const serviceKey = signDigest(regionKey, 'ses');
  const key = signDigest(serviceKey, 'aws4_request');
  const signature = signDigest(key, ['AWS4-HMAC-SHA256', date, scope, canonicalHash].join('\n')).toString('hex');
  expect(headers.authorization).toBe(
    `AWS4-HMAC-SHA256 Credential=${identity.accessKeyId}/${scope}, SignedHeaders=${signed}, Signature=${signature}`,
  );
}

type ResolveMiddleware = SendEmailCommand['resolveMiddleware'];
type SdkHandler = Parameters<ResolveMiddleware>[1]['requestHandler'];

function interceptSdkRequest(wrap: (send: SdkHandler['handle']) => SdkHandler['handle']) {
  const resolve = SendEmailCommand.prototype.resolveMiddleware;
  vi.spyOn(SendEmailCommand.prototype, 'resolveMiddleware').mockImplementation(function (
    this: SendEmailCommand,
    ...args
  ) {
    const handler = args[1].requestHandler;
    args[1].requestHandler = { ...handler, handle: wrap(handler.handle.bind(handler)) };
    return resolve.apply(this, args);
  });
}

describe('SES configuration and preflight', () => {
  it('accepts an explicit identity or SDK provider and rejects other options without reading getters', () => {
    const get = vi.fn(() => SES_IDENTITY);
    const credentials = vi.fn(async () => SES_IDENTITY);
    const bad = expect.objectContaining({ code: 'invalid_config', message: 'Invalid email service configuration.' });
    const ref = { kind: 'ses', key: SES_OPTIONS.key, mode: 'live' };
    expect(createSesProvider(SES_OPTIONS).ref).toEqual(ref);
    expect(createSesProvider({ ...SES_OPTIONS, credentials }).ref).toEqual(ref);
    for (const options of [
      undefined,
      { key: 'bad/key', region: SES_REGION, credentials },
      Object.defineProperty({ ...SES_OPTIONS }, 'credentials', { get }),
      ...[
        { region: 'us-west-2.forged.invalid' },
        { region: 'fips-us-west-2' },
        { region: ' us-west-2' },
        { credentials: undefined },
        { credentials: { ...SES_IDENTITY, accessKeyId: 'unsafe/id' } },
        { credentials: { ...SES_IDENTITY, secretAccessKey: 'secret\r\n' } },
        { credentials: { ...SES_IDENTITY, sessionToken: 'token\r\n' } },
        { credentials: { ...SES_IDENTITY, expiration: new Date(NaN) } },
        { credentials: Object.defineProperty({ ...SES_IDENTITY }, 'accessKeyId', { get }) },
        { endpoint: 'https://127.0.0.1' },
        { client: {} },
        { requestHandler: {} },
        { maxAttempts: 2 },
        { mode: 'sandbox' },
        { io: {} },
      ].map((extra) => ({ ...SES_OPTIONS, ...extra })),
    ]) {
      expect(() => createSesProvider(options as SesProviderOptions)).toThrow(bad);
    }
    expect(get).not.toHaveBeenCalled();
    expect(credentials).not.toHaveBeenCalled();
  });

  it('rejects wrong refs and unverified attachments before credentials or any I/O', () => {
    const credentials = vi.fn();
    const io = vi.fn();
    const provider = createSesProfile({ ...SES_OPTIONS, credentials }, { resolver: io, connect: io, request: io });
    const part = sesAttachment(Uint8Array.of(1, 2, 3));
    const input = sesSubmission({}, [part]);
    for (const providerRef of [
      { ...provider.ref, key: 'another' },
      { ...provider.ref, kind: 'sendgrid' },
      { ...provider.ref, mode: 'sandbox' },
    ]) {
      const candidate = { ...input, snapshot: { ...input.snapshot, provider: providerRef } };
      expect(() => provider.prepare(candidate as ProviderSubmission<SesSnapshot>)).toThrow();
    }
    for (const attachments of [
      [],
      [{ ...part, bytes: Uint8Array.of(4, 5, 6) }],
      [{ ...part, ref: { ...part.ref, version: 'v2' } }],
    ]) {
      expect(() => provider.prepare({ ...input, attachments })).toThrow(
        expect.objectContaining({ code: 'invalid_snapshot' }),
      );
    }
    expect(provider.prepare(input)).toBeDefined();
    expect(credentials).not.toHaveBeenCalled();
    expect(io).not.toHaveBeenCalled();
  });

  it('keeps invalid calls reusable but consumes a valid pre-aborted submission without resolving credentials', async () => {
    const credentials = vi.fn();
    const io = vi.fn();
    const provider = createSesProfile({ ...SES_OPTIONS, credentials }, { resolver: io, connect: io, request: io });
    const prepared = provider.prepare(sesSubmission());
    expect([provider, provider.ref, prepared].every(Object.isFrozen)).toBe(true);
    await expect(prepared.submit(call(0))).rejects.toMatchObject({ code: 'invalid_config' });
    await expect(prepared.submit({ timeoutMs: 50 } as ProviderCall)).rejects.toMatchObject({ code: 'invalid_config' });
    const result = await prepared.submit(call(1, AbortSignal.abort(new Error('private abort reason'))));
    expect(result).toEqual({ ...UNKNOWN, stage: 'connect', reason: 'provider_aborted' });
    expect(Object.isFrozen(result)).toBe(true);
    await expect(prepared.submit(call())).rejects.toMatchObject({ code: 'closed' });
    expect(credentials).not.toHaveBeenCalled();
    expect(io).not.toHaveBeenCalled();
  });

  it.each([
    () => ({ ...SES_IDENTITY, expiration: new Date(0) }),
    () => ({ ...SES_IDENTITY, sessionToken: 'not a session token' }),
    () =>
      Promise.reject(
        Object.assign(new Error('synthetic private credential failure'), { name: 'TooManyRequestsException' }),
      ),
  ])('reports unavailable signing credentials as configuration failure without DNS', async (resolve) => {
    const io = vi.fn();
    const provider = createSesProfile(
      { ...SES_OPTIONS, credentials: resolve },
      { resolver: io, connect: io, request: io },
    );
    await expect(provider.prepare(sesSubmission()).submit(call())).resolves.toEqual(CONFIGURATION);
    expect(io).not.toHaveBeenCalled();
  });
});

describe('SES signed submissions', () => {
  it('preserves two concurrent snapshots, UTF-8 content, address groups and verified attachments', async () => {
    const onlyCopy = sesSubmission({
      envelope: {
        from: { address: 'Sender@Example.INVALID' },
        to: [],
        cc: [{ address: 'Copy@Example.INVALID' }],
        bcc: [{ address: 'Hidden@Example.INVALID' }],
      },
    });
    const to = [{ address: 'First@Example.INVALID' }, { address: 'Second+tag@Example.INVALID' }];
    const backing = Buffer.from([9, 0x00, 0xff, 0x0d, 0x0a, 0xc0, 3]);
    const packet = sesAttachment(backing.subarray(1, 6));
    const text = 'Été {{literal}} — 📬\n';
    const full = sesSubmission(
      {
        envelope: {
          from: { address: 'Sender@Example.INVALID' },
          to,
          cc: [{ address: 'CC@Example.INVALID' }],
          bcc: [{ address: 'BCC@Example.INVALID' }],
          replyTo: { address: 'Reply@Example.INVALID' },
        },
        text,
      },
      [packet],
    );
    const replies: (() => void)[] = [];
    const server = await loopback(({ body, socket }) => {
      replies.push(() => socket.write(body.includes(full.attemptId) ? SUCCESS : THROTTLE));
      if (replies.length === 2) for (const send of replies) send();
    });
    const trace = traceLoopback(server.port, tls.ca);
    const credentials = vi.fn(async () => SES_IDENTITY);
    const provider = createSesProfile({ ...SES_OPTIONS, credentials }, trace.io);
    const prepared = [provider.prepare(onlyCopy), provider.prepare(full)];
    expect(credentials).not.toHaveBeenCalled();
    expect(trace.dns.names).toEqual([]);
    expect(server.peers).toEqual([]);
    to.reverse();
    backing.fill(9);
    packet.ref.filename = 'mutated.bin';
    const pending = prepared.map((submission) => submission.submit(call()));
    await expect(prepared[0]!.submit(call())).rejects.toMatchObject({ code: 'closed' });
    await expect(Promise.all(pending)).resolves.toEqual([THROTTLED, ACCEPTED]);

    expect(credentials).toHaveBeenCalledTimes(2);
    expect(trace.requests).toHaveLength(2);
    expect(trace.dns).toEqual({ names: Array(4).fill(SES_HOST), cancels: 2 });
    expect(trace.dials).toHaveLength(2);
    for (const dial of trace.dials) {
      expect(dial).toMatchObject({
        port: 443,
        servername: SES_HOST,
        rejectUnauthorized: true,
        minVersion: 'TLSv1.2',
        ALPNProtocols: ['http/1.1'],
      });
    }
    expect(server.posts).toHaveLength(2);
    const documents = new Map();
    for (const post of server.posts) {
      expectSigned(post);
      const payload = JSON.parse(post.body.toString('utf8'));
      documents.set(payload.EmailTags[0].Value, payload);
    }
    const subject = { Data: full.snapshot.subject, Charset: 'UTF-8' };
    const html = { Data: full.snapshot.html, Charset: 'UTF-8' };
    expect(documents.get(onlyCopy.attemptId)).toStrictEqual({
      FromEmailAddress: 'Sender@Example.INVALID',
      Destination: { CcAddresses: ['Copy@Example.INVALID'], BccAddresses: ['Hidden@Example.INVALID'] },
      Content: { Simple: { Subject: subject, Body: { Html: html } } },
      EmailTags: [{ Name: 'email-service-attempt-id', Value: onlyCopy.attemptId }],
    });
    expect(documents.get(full.attemptId)).toStrictEqual({
      FromEmailAddress: 'Sender@Example.INVALID',
      Destination: {
        ToAddresses: ['First@Example.INVALID', 'Second+tag@Example.INVALID'],
        CcAddresses: ['CC@Example.INVALID'],
        BccAddresses: ['BCC@Example.INVALID'],
      },
      ReplyToAddresses: ['Reply@Example.INVALID'],
      Content: {
        Simple: {
          Subject: subject,
          Body: { Html: html, Text: { Data: text, Charset: 'UTF-8' } },
          Attachments: [
            {
              FileName: 'packet.bin',
              ContentType: 'application/octet-stream',
              RawContent: 'AP8NCsA=',
              ContentDisposition: 'ATTACHMENT',
              ContentTransferEncoding: 'BASE64',
            },
          ],
        },
      },
      EmailTags: [{ Name: 'email-service-attempt-id', Value: full.attemptId }],
    });
    await expectClosed(server, trace, 2);
  });

  it('signs the actual encoded length near the cap and omits an absent session token', async () => {
    const server = await loopback(({ socket }) => socket.write(SUCCESS));
    const trace = traceLoopback(server.port, tls.ca);
    const identity = { accessKeyId: SES_IDENTITY.accessKeyId, secretAccessKey: SES_IDENTITY.secretAccessKey };
    const provider = createSesProfile({ ...SES_OPTIONS, credentials: identity }, trace.io);
    const original = { ...identity };
    identity.accessKeyId = 'CHANGEDBEFOREATTEMPT';
    const size = MESSAGE_LIMITS.attachmentBytes;
    const attachments = [
      sesAttachment(Buffer.alloc(size, 0x11)),
      sesAttachment(Buffer.alloc(size, 0x22), 'second.bin'),
      sesAttachment(Buffer.alloc(MESSAGE_LIMITS.totalAttachmentBytes - 2 * size, 0x33), 'third.bin'),
    ];
    const input = sesSubmission({ html: '"'.repeat(500_000) }, attachments);
    await expect(provider.prepare(input).submit(call())).resolves.toEqual(ACCEPTED);
    const post = server.posts[0]!;
    expect(post.body.length).toBeLessThanOrEqual(SES_REQUEST_MAX_BYTES);
    expect(post.body.length).toBeGreaterThan(7_900_000);
    expectSigned(post, original);
    const document = JSON.parse(post.body.toString('utf8'));
    const parts = document.Content.Simple.Attachments as { RawContent: string }[];
    expect(
      parts.map(({ RawContent }) => createHash('sha256').update(Buffer.from(RawContent, 'base64')).digest('hex')),
    ).toEqual(attachments.map(({ ref }) => ref.sha256));
    await expectClosed(server, trace);
  });

  it('waits for the durable worker handoff acknowledgement before credentials, DNS or POST', async () => {
    const server = await loopback(({ socket }) => socket.write(SUCCESS));
    const trace = traceLoopback(server.port, tls.ca);
    const credentials = vi.fn(async () => SES_IDENTITY);
    const provider = createSesProfile({ ...SES_OPTIONS, credentials }, trace.io);
    const store = createMemoryEmailStore();
    await store.ready();
    const scope = 'ses-fixture';
    const registry = createEmailTemplateRegistry({
      receipt: defineSesHtmlTemplate({
        kind: 'ses-html',
        revision: 'v1',
        defaults: { from: { address: 'from@example.invalid' } },
        parseInput: () => undefined,
        prepare: () => ({ to: [{ address: 'to@example.invalid' }], subject: 'Fixture', html: '<p>Fixture</p>' }),
      }),
    });
    const { job } = await createEmailService({ scope, store, registry }).enqueue({
      templateKey: 'receipt',
      provider: provider.ref,
      input: undefined,
      intent: { orderId: 123 },
      key: { kind: 'single', idempotencyKey: 'handoff' },
    });
    const recorded = latch<string>();
    const acknowledge = latch<void>();
    const markHandoff: EmailStore['markHandoff'] = async (...args) => {
      const grant = await store.markHandoff(...args);
      if (grant) {
        recorded.release(args[1].attemptId);
        await acknowledge.reached;
      }
      return grant;
    };
    const worker = createEmailWorker({ scope, store: { ...store, markHandoff }, providers: [provider] });
    const pending = worker.run({ limit: 1 });
    let attemptId: string;
    try {
      attemptId = await atBarrier(recorded.reached, 'durable SES handoff');
      expect(credentials).not.toHaveBeenCalled();
      expect(trace.dns.names).toEqual([]);
      expect(server.peers).toEqual([]);
    } finally {
      acknowledge.release();
    }
    await expect(pending).resolves.toMatchObject({
      items: [{ jobId: job.jobId, attemptId, status: 'accepted', providerInvoked: true }],
      counts: { providerCalls: 1 },
    });
    expect(credentials).toHaveBeenCalledOnce();
    expect(server.posts).toHaveLength(1);
    expect(JSON.parse(server.posts[0]!.body.toString('utf8')).EmailTags).toEqual([
      { Name: 'email-service-attempt-id', Value: attemptId },
    ]);
    await expectClosed(server, trace);
  });

  it('ignores AWS endpoint, retry, region, defaults, credential and trace environment/config overrides', async () => {
    const unintended = await listen(createServer((socket) => socket.destroy()));
    servers.push(unintended);
    const url = `http://127.0.0.1:${unintended.port}`;
    const server = await loopback(({ socket }) => socket.write(THROTTLE));
    const trace = traceLoopback(server.port, tls.ca);
    const directory = mkdtempSync(join(tmpdir(), 'ses-sdk-config-'));
    try {
      const config = join(directory, 'config');
      writeFileSync(
        config,
        `[profile fixture]\nregion = eu-central-2\nendpoint_url = ${url}\nretry_mode = adaptive\nmax_attempts = 6\n`,
      );
      vi.stubEnv('AWS_EXECUTION_ENV', undefined);
      for (const [key, value] of Object.entries({
        AWS_CONFIG_FILE: config,
        AWS_SHARED_CREDENTIALS_FILE: join(directory, 'credentials'),
        AWS_PROFILE: 'fixture',
        AWS_ENDPOINT_URL: url,
        AWS_ENDPOINT_URL_SESV2: url,
        AWS_IGNORE_CONFIGURED_ENDPOINT_URLS: 'false',
        AWS_REGION: 'eu-west-3',
        AWS_USE_FIPS_ENDPOINT: 'true',
        AWS_USE_DUALSTACK_ENDPOINT: 'true',
        AWS_AUTH_SCHEME_PREFERENCE: 'sigv4a',
        AWS_RETRY_MODE: 'adaptive',
        AWS_MAX_ATTEMPTS: '7',
        AWS_DEFAULTS_MODE: 'auto',
        AWS_EC2_METADATA_DISABLED: 'false',
        AWS_EC2_METADATA_SERVICE_ENDPOINT: url,
        AWS_CONTAINER_CREDENTIALS_FULL_URI: url,
        AWS_ACCESS_KEY_ID: 'AMBIENTACCESSKEY',
        AWS_SECRET_ACCESS_KEY: 'ambient-secret',
        AWS_LAMBDA_FUNCTION_NAME: 'ambient-business-name',
        _X_AMZN_TRACE_ID: 'Root=1-00000000-000000000000000000000000',
        AWS_SDK_UA_APP_ID: 'ambient-application-id',
        HTTPS_PROXY: url,
      })) {
        vi.stubEnv(key, value);
      }
      const provider = createSesProfile(SES_OPTIONS, trace.io);
      await expect(provider.prepare(sesSubmission()).submit(call())).resolves.toEqual(THROTTLED);
      vi.stubEnv('AWS_ENDPOINT_URL', undefined);
      vi.stubEnv('AWS_ENDPOINT_URL_SESV2', undefined);
      await expect(provider.prepare(sesSubmission()).submit(call())).resolves.toEqual(THROTTLED);
      expect(trace.requests).toHaveLength(2);
      expect(server.posts).toHaveLength(2);
      for (const post of server.posts) expectSigned(post);
      expect(unintended.peers).toEqual([]);
      await expectClosed(server, trace, 2);
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });
});

describe('SES complete response evidence', () => {
  it.each([
    [400, 'MessageRejected'],
    [400, 'BadRequestException'],
    [400, 'LimitExceededException'],
    [400, 'MailFromDomainNotVerifiedException'],
    [400, 'SendingPausedException'],
    [400, 'AccountSuspendedException'],
    [404, 'NotFoundException'],
    [403, 'AccessDeniedException'],
    [401, 'NotAuthorized'],
  ])('recognizes only the documented rejection pair %i %s', async (status, code) => {
    await expect(
      reply(sesResponse(status, { __type: `com.amazonaws.sesv2#${code}`, message: 'Private diagnostic' })),
    ).resolves.toEqual(REJECTED);
  });

  it('normalizes distinct wire throttle forms, adopting the later relative and absolute retry floors', async () => {
    const later = 'Sun, 29 Nov 2026 05:20:00 GMT';
    await expect(
      reply(
        sesResponse(429, { message: 'A private provider diagnostic' }, [
          'X-Amzn-Errortype: TooManyRequestsException',
          `Retry-After: ${later}`,
          'x-amz-retry-after: 12000',
        ]),
      ),
    ).resolves.toEqual({ ...THROTTLED, retryHint: { delayMs: 12_000, notBefore: Date.parse(later) } });
    await expect(
      reply(sesResponse(400, { Code: 'ThrottlingException' }, ['Retry-After: 10', 'X-Amz-Retry-After: 20000'])),
    ).resolves.toEqual({ ...THROTTLED, retryHint: { delayMs: 20_000 } });
    await expect(
      reply(sesResponse(429, { code: 'TooManyRequestsException' }, ['Retry-After: 3', 'X-Amz-Retry-After: 250'])),
    ).resolves.toEqual({ ...THROTTLED, retryHint: { delayMs: 3_000 } });
    await expect(
      reply(fixedResponse(429, ['X-Amzn-Errortype: TooManyRequestsException', 'X-Amz-Retry-After: 0'])),
    ).resolves.toEqual({ ...THROTTLED, retryHint: { delayMs: 0 } });
  });

  it.each([
    ['Retry-After: 1', 'retry-after: 10'],
    ['X-Amz-Retry-After: 1000', 'x-amz-retry-after: 10000'],
    ['Retry-After: bogus', 'X-Amz-Retry-After: 12000'],
    ['Retry-After: 3', 'X-Amz-Retry-After: 1.5'],
    ['Retry-After: 1, 2'],
    ['Retry-After: Sun, 30 Feb 2026 05:20:00 GMT'],
    ['X-Amz-Retry-After:'],
  ])('does not authorize retry from a confirmed throttle with ambiguous floors (%s)', async (...headers) => {
    await expect(reply(sesResponse(429, { code: 'TooManyRequestsException' }, headers))).resolves.toEqual(UNKNOWN);
  });

  it.each([
    ['absent', {}],
    ['numeric', { MessageId: 1 }],
    ['empty', { MessageId: '' }],
    ['non-opaque', { MessageId: 'a private message' }],
    ['overlong', { MessageId: 'a'.repeat(129) }],
    ['reflecting the access key', { MessageId: SES_IDENTITY.accessKeyId }],
    ['reflecting the secret', { MessageId: `x.${SES_IDENTITY.secretAccessKey}.y` }],
    ['reflecting the token', { MessageId: `x.${SES_IDENTITY.sessionToken}.y` }],
    ['with an error marker', { MessageId: ID, code: 'MessageRejected' }],
  ])('returns uncertainty for a %s ID at status 200', async (_label, body) => {
    await expect(reply(sesResponse(200, body))).resolves.toEqual(UNKNOWN);
  });

  it('drops a response ID that echoes the request signature', async () => {
    await expect(
      respond(({ request, socket }) => {
        const authorization = request.headers.authorization!;
        const signature = authorization.slice(authorization.indexOf(', Signature=') + ', Signature='.length);
        expect(signature).toMatch(/^[a-f0-9]{64}$/);
        socket.end(sesResponse(200, { MessageId: `before.${signature}.after` }));
      }),
    ).resolves.toEqual(UNKNOWN);
  });

  it.each([
    ['redirect', sesResponse(307, { MessageId: ID }, ['Location: https://forbidden.invalid'])],
    ['non-200 success', sesResponse(202, { MessageId: ID })],
    ['bare 429', sesResponse(429, {})],
    ['wrong throttle status', sesResponse(400, { code: 'TooManyRequestsException' })],
    ['wrong rejection status', sesResponse(403, { code: 'MessageRejected' })],
    ['unrecognized denial', sesResponse(403, { code: 'OtherError' })],
    ['arbitrary error name', sesResponse(429, { name: 'TooManyRequestsException' })],
    [
      'conflicting error sources',
      sesResponse(429, { code: 'OtherError' }, ['X-Amzn-Errortype: TooManyRequestsException']),
    ],
    [
      'duplicate error header',
      fixedResponse(429, ['X-Amzn-Errortype: TooManyRequestsException', 'x-amzn-errortype: TooManyRequestsException']),
    ],
    ['comma list error type', fixedResponse(429, ['X-Amzn-Errortype: TooManyRequestsException, OtherError'])],
    ['duplicate JSON code', fixedResponse(429, [], '{"code":"OtherError","c\\u006fde":"TooManyRequestsException"}')],
    ['duplicate JSON ID', fixedResponse(200, [], `{"MessageId":"other","MessageId":"${ID}"}`)],
    ['ambiguous JSON code casing', sesResponse(429, { Code: 'OtherError', code: 'TooManyRequestsException' })],
    ['malformed JSON with an error header', fixedResponse(429, ['X-Amzn-Errortype: TooManyRequestsException'], '{')],
    ['unexpected media', fixedResponse(200, ['Content-Type: text/html'], `{"MessageId":"${ID}"}`)],
    ['server failure with a throttle code', sesResponse(500, { code: 'ThrottlingException' })],
    ['server failure with a rejection code', sesResponse(503, { code: 'MessageRejected' })],
  ])('does not infer acceptance or refusal from %s', async (_label, raw) => {
    await expect(reply(raw)).resolves.toEqual(UNKNOWN);
  });

  it('confirms a complete ordinary chunked acknowledgement split across TLS reads', async () => {
    const body = JSON.stringify({ MessageId: ID });
    const server = await loopback(({ socket }) =>
      socket.write(
        responseHead(200, ['Transfer-Encoding: chunked', 'Content-Type: application/json']) +
          `${body.length.toString(16)}\r\n${body.slice(0, 5)}`,
      ),
    );
    const trace = traceLoopback(server.port, tls.ca);
    const result = createSesProfile(SES_OPTIONS, trace.io).prepare(sesSubmission()).submit(call());
    await atBarrier(trace.responseData.reached, 'the first SES response bytes');
    server.posts[0]!.socket.write(`${body.slice(5)}\r\n0\r\n\r\n`);
    await expect(result).resolves.toEqual(ACCEPTED);
    await expectClosed(server, trace);
  });

  it.each([
    ['truncated body with a valid document', SUCCESS.replace(/Content-Length: \d+/, 'Content-Length: 3200')],
    ['truncated throttle', THROTTLE.replace(/Content-Length: \d+/, 'Content-Length: 2048')],
    ['truncated headers', 'HTTP/1.1 429 Fixture\r\nX-Amzn-Errortype: TooManyRequestsException'],
    ['conflicting framing', sesResponse(429, { code: 'TooManyRequestsException' }, ['Transfer-Encoding: chunked'])],
    ['close-delimited', responseHead(429, ['X-Amzn-Errortype: TooManyRequestsException']) + '{}'],
    ['surplus fixed data', THROTTLE + 'extra'],
    [
      'surplus chunked data',
      responseHead(429, ['Transfer-Encoding: chunked', 'X-Amzn-Errortype: TooManyRequestsException']) +
        '0\r\n\r\nextra',
    ],
    ['untrusted encoding', sesResponse(400, { code: 'MessageRejected' }, ['Content-Encoding: gzip'])],
    [
      'wire budget exceeded by headers',
      sesResponse(429, { code: 'TooManyRequestsException' }, [`X-Opaque: ${'.'.repeat(HTTPS_RESPONSE_MAX_BYTES)}`]),
    ],
    [
      'wire budget exceeded by body',
      sesResponse(429, { code: 'TooManyRequestsException', message: '.'.repeat(HTTPS_RESPONSE_MAX_BYTES) }),
    ],
  ])('discards a recognizable SES status/code with %s', async (_label, raw) => {
    await expect(reply(raw)).resolves.toEqual(UNKNOWN);
  });

  it('does not interpret invalid UTF-8 even in otherwise valid JSON', async () => {
    const bad = Buffer.from(sesResponse(200, { MessageId: ID, Details: '?' }));
    bad[bad.indexOf(0x3f)] = 0xff;
    await expect(reply(bad)).resolves.toEqual(UNKNOWN);
  });
});

describe('SES native ownership and dispatch fence', () => {
  it.each([
    'second handler call',
    'invalid endpoint',
    'invalid path',
    'wrong method',
    'oversized bytes',
    'unsigned length',
    'wrong payload hash',
    'wrong signal',
  ] as const)('bounds SDK middleware at the native boundary (%s)', async (test) => {
    const server = await loopback(({ socket }) => socket.write(SUCCESS));
    const trace = traceLoopback(server.port, tls.ca);
    const repeated: Promise<unknown>[] = [];
    const afterSettlement = latch<void>();
    interceptSdkRequest((send) => (wire, options) => {
      switch (test) {
        case 'second handler call': {
          const result = send(wire, options);
          repeated.push(
            afterSettlement.reached
              .then(() => send(wire, options))
              .then(
                () => false,
                () => true,
              ),
          );
          return result;
        }
        case 'invalid endpoint':
          wire.hostname = 'email.eu-west-3.amazonaws.com';
          break;
        case 'invalid path':
          wire.path = '/v2/email/outbound-emails?redirect';
          break;
        case 'wrong method':
          wire.method = 'GET';
          break;
        case 'oversized bytes':
          wire.body = new Uint8Array(SES_REQUEST_MAX_BYTES + 1);
          wire.headers['content-length'] = String(wire.body.length);
          break;
        case 'unsigned length':
          wire.headers.authorization = wire.headers.authorization!.replace('content-length;', '');
          break;
        case 'wrong payload hash':
          wire.headers['x-amz-content-sha256'] = '0'.repeat(64);
          break;
        case 'wrong signal':
          return send(wire, { abortSignal: new AbortController().signal });
      }
      return send(wire, options);
    });
    const result = await createSesProfile(SES_OPTIONS, trace.io).prepare(sesSubmission()).submit(call());
    if (test === 'second handler call') {
      afterSettlement.release();
      expect(result).toEqual(ACCEPTED);
      expect(await Promise.all(repeated)).toEqual([true]);
    } else if (test === 'wrong signal') {
      expect(result).toEqual({ ...UNKNOWN, stage: 'connect' });
    } else {
      expect(result).toEqual(CONFIGURATION);
    }
    const count = test === 'second handler call' ? 1 : 0;
    expect(trace.requests).toHaveLength(count);
    expect(server.posts).toHaveLength(count);
    expect(trace.dns.names).toHaveLength(2 * count);
    await expectClosed(server, trace, count);
  });

  it.each(['untrusted CA', 'wrong SNI'] as const)('never launches HTTP after %s', async (kind) => {
    const server = await loopback(undefined, kind === 'wrong SNI' ? wrongName : tls);
    const trace = traceLoopback(server.port, wrongName.ca);
    const result = await createSesProfile(SES_OPTIONS, trace.io).prepare(sesSubmission()).submit(call());
    expect(result).toEqual({ ...CONFIGURATION, stage: 'tls' });
    expect(trace.dials).toHaveLength(1);
    expect(trace.requests).toEqual([]);
    expect(server.posts).toEqual([]);
    await expectClosed(server, trace);
  });

  it('calls only a proven transient pre-transmission transport failure safe to retry', async () => {
    const failed: HttpsResolver['resolve4'] = (_host, callback) =>
      queueMicrotask(() => callback(Object.assign(new Error('private lookup failure'), { code: 'ESERVFAIL' }), []));
    const io = vi.fn();
    const cancel = vi.fn();
    const provider = createSesProfile(SES_OPTIONS, {
      resolver: () => ({ resolve4: failed, resolve6: failed, cancel }),
      connect: io,
      request: io,
    });
    await expect(provider.prepare(sesSubmission()).submit(call())).resolves.toEqual({
      outcome: 'unsubmitted',
      retry: 'safe_transient',
      stage: 'connect',
      reason: 'not_transmitted',
    });
    expect(cancel).toHaveBeenCalledOnce();
    expect(io).not.toHaveBeenCalled();
  });

  it('returns uncertainty after a partial request reaches a verified TLS peer', async () => {
    const firstBytes = latch<Buffer>();
    const server = await listen(
      createTlsServer({ ...tls.server, ALPNProtocols: ['http/1.1'] }, (socket) => {
        socket.on('error', () => {});
        socket.once('data', (data) => {
          firstBytes.release(Buffer.isBuffer(data) ? data : Buffer.from(data));
          socket.destroy();
        });
      }),
    );
    servers.push(server);
    const trace = traceLoopback(server.port, tls.ca);
    const result = createSesProfile(SES_OPTIONS, trace.io)
      .prepare(sesSubmission({ html: 'x'.repeat(MESSAGE_LIMITS.htmlBytes) }))
      .submit(call());
    const began = await atBarrier(firstBytes.reached, 'partial SES request');
    expect(began.toString('utf8')).toMatch(/^POST \/v2\/email\/outbound-emails HTTP\/1\.1\r\n/);
    expect(began.length).toBeLessThan(MESSAGE_LIMITS.htmlBytes);
    await expect(result).resolves.toEqual(UNKNOWN);
    expect(trace.requests).toHaveLength(1);
    await expectClosed(server, trace);
  });

  it('holds a dropped acknowledgement after the full POST as unknown', async () => {
    await expect(respond(({ socket }) => socket.destroy())).resolves.toEqual(UNKNOWN);
  });

  it.each(['abort', 'deadline'] as const)(
    'bounds pending credentials by %s and observes a late result or rejection',
    async (stop) => {
      const entered = latch<void>();
      const credential = latch<typeof SES_IDENTITY | Error>();
      const credentials = vi.fn(async () => {
        entered.release();
        const result = await credential.reached;
        if (result instanceof Error) throw result;
        return result;
      });
      const io = vi.fn();
      const provider = createSesProfile({ ...SES_OPTIONS, credentials }, { resolver: io, connect: io, request: io });
      const ac = new AbortController();
      const result = provider.prepare(sesSubmission()).submit(call(stop === 'abort' ? 3_000 : 100, ac.signal));
      await atBarrier(entered.reached, 'pending SES credentials');
      if (stop === 'abort') {
        ac.abort(new Error('private stop cause'));
      }
      await expect(result).resolves.toEqual({
        ...UNKNOWN,
        stage: 'connect',
        reason: stop === 'abort' ? 'provider_aborted' : 'provider_timeout',
      });
      credential.release(stop === 'abort' ? SES_IDENTITY : new Error('private late credential failure'));
      await setImmediate();
      expect(credentials).toHaveBeenCalledOnce();
      expect(io).not.toHaveBeenCalled();
    },
  );

  it.each(['abort', 'deadline'] as const)('does not admit a signed SDK continuation after %s', async (stop) => {
    const entered = latch<void>();
    const release = latch<void>();
    const lateAttempt = latch<boolean>();
    interceptSdkRequest((send) => async (wire, options) => {
      entered.release();
      await release.reached;
      const result = send(wire, options);
      void result.then(
        () => lateAttempt.release(false),
        () => lateAttempt.release(true),
      );
      return result;
    });
    const io = vi.fn();
    const provider = createSesProfile(SES_OPTIONS, { resolver: io, connect: io, request: io });
    const ac = new AbortController();
    const result = provider.prepare(sesSubmission()).submit(call(stop === 'abort' ? 3_000 : 200, ac.signal));
    await atBarrier(entered.reached, 'signed SES request');
    if (stop === 'abort') ac.abort();
    await expect(result).resolves.toEqual({
      ...UNKNOWN,
      stage: 'connect',
      reason: stop === 'abort' ? 'provider_aborted' : 'provider_timeout',
    });
    release.release();
    await expect(atBarrier(lateAttempt.reached, 'a blocked late dispatch')).resolves.toBe(true);
    expect(io).not.toHaveBeenCalled();
  });

  it.each([
    ['credentials', 'deadline'],
    ['SDK', 'abort'],
  ] as const)('keeps profile capacity occupied during pending %s work after %s', async (blockedAt, stopKind) => {
    const server = await loopback(({ socket }) => socket.write(SUCCESS));
    const trace = traceLoopback(server.port, tls.ca);
    const gates = Array.from({ length: 16 }, () => latch<void>());
    const allEntered = latch<void>();
    let entered = 0;
    const block = () => {
      const gate = gates[entered++];
      if (entered === gates.length) allEntered.release();
      return gate?.reached;
    };
    const credentials = vi.fn(async () => {
      if (blockedAt === 'credentials') await block();
      return SES_IDENTITY;
    });
    if (blockedAt === 'SDK') {
      interceptSdkRequest((send) => async (wire, options) => {
        await block();
        return send(wire, options);
      });
    }
    const provider = createSesProfile({ ...SES_OPTIONS, credentials }, trace.io);
    const stops = gates.map(() => new AbortController());
    const timeoutMs = stopKind === 'deadline' ? 250 : 3_000;
    const pending = stops.map(({ signal }) => provider.prepare(sesSubmission()).submit(call(timeoutMs, signal)));
    const aborted = { ...UNKNOWN, stage: 'connect', reason: 'provider_aborted' };
    const stopped = stopKind === 'deadline' ? { ...aborted, reason: 'provider_timeout' } : aborted;
    try {
      await atBarrier(allEntered.reached, `all SES ${blockedAt} calls`);
      if (stopKind === 'abort') {
        for (const stop of stops) stop.abort();
      }
      await expect(Promise.all(pending)).resolves.toEqual(gates.map(() => stopped));

      const saturated = provider.prepare(sesSubmission());
      await expect(saturated.submit(call())).resolves.toEqual(NOT_TRANSMITTED);
      await expect(saturated.submit(call())).rejects.toMatchObject({ code: 'closed' });
      await expect(provider.prepare(sesSubmission()).submit(call(3_000, AbortSignal.abort()))).resolves.toEqual(
        aborted,
      );
      await expect(provider.prepare(sesSubmission()).submit(call())).resolves.toEqual(NOT_TRANSMITTED);
      expect(credentials).toHaveBeenCalledTimes(gates.length);
      expect(trace.dns.names).toEqual([]);
      expect(server.peers).toEqual([]);

      gates[0]!.release();
      await setImmediate(); // Let the underlying credential/SDK promise, including its rejection observers, drain.
      expect(trace.dns.names).toEqual([]);
      await expect(provider.prepare(sesSubmission()).submit(call())).resolves.toEqual(ACCEPTED);
      expect(credentials).toHaveBeenCalledTimes(gates.length + 1);
    } finally {
      for (const stop of stops) stop.abort();
      for (const gate of gates) gate.release();
      await Promise.allSettled(pending);
      await setImmediate();
    }
    expect(trace.requests).toHaveLength(1);
    expect(server.posts).toHaveLength(1);
    await expectClosed(server, trace);
  });

  it('uses the same monotonic deadline at native dispatch even when the timer has not fired', async () => {
    let monotonic = 0;
    const clock: EmailClock = {
      now: Date.now,
      monotonicNow: () => monotonic,
      sleep: (_delay, signal) => new Promise<void>((resolve) => signal.addEventListener('abort', () => resolve())),
    };
    interceptSdkRequest((send) => (wire, options) => {
      monotonic = 50;
      return send(wire, options);
    });
    const io = vi.fn();
    const provider = createSesProfile(SES_OPTIONS, { resolver: io, connect: io, request: io, clock });
    await expect(provider.prepare(sesSubmission()).submit(call(50))).resolves.toEqual({
      ...UNKNOWN,
      stage: 'connect',
      reason: 'provider_timeout',
    });
    expect(io).not.toHaveBeenCalled();
  });

  it.each(['abort', 'deadline'] as const)('closes an active response at %s before submit settles', async (stop) => {
    const server = await loopback(({ socket }) =>
      socket.write(responseHead(429, ['Content-Length: 400', 'X-Amzn-Errortype: TooManyRequestsException']) + '{'),
    );
    const trace = traceLoopback(server.port, tls.ca);
    const ac = new AbortController();
    // The caller's listener cannot block package-owned cancellation.
    ac.signal.addEventListener('abort', (event) => event.stopImmediatePropagation(), { once: true });
    const result = createSesProfile(SES_OPTIONS, trace.io)
      .prepare(sesSubmission())
      .submit(call(stop === 'abort' ? 3_000 : 500, ac.signal));
    await atBarrier(trace.responseData.reached, 'partial SES response');
    if (stop === 'abort') ac.abort();
    await expect(result).resolves.toEqual({
      ...UNKNOWN,
      reason: stop === 'abort' ? 'provider_aborted' : 'provider_timeout',
    });
    expect(server.posts).toHaveLength(1);
    expect(trace.requests).toHaveLength(1);
    await expectClosed(server, trace);
  });
});
