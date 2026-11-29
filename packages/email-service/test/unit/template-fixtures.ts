import type { EmailClock, PreparedEmailCommand } from '../../src';
import { defineLocalTemplate, defineSendGridTemplate } from '../../src';

export const NOW = 1_700_000_000_000;
export const SCOPE = 'Tenant-1';
export const FROM = { address: 'sender@example.invalid', name: 'Synthetic sender' };
export const TO = { address: 'Receiver@xn--example.invalid' };
export const SMTP = { kind: 'smtp', key: 'smtp-profile', mode: 'live' } as const;
export const SENDGRID = { kind: 'sendgrid', key: 'sg-profile', mode: 'sandbox' } as const;
export const TEMPLATE_ID = `d-${'a1'.repeat(16)}`;
export const ATTACHMENT = {
  resolverKey: 'files',
  id: 'report.1',
  version: 'v1',
  filename: 'Résumé.pdf',
  contentType: 'application/pdf',
  byteLength: 3,
  sha256: 'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad',
};

export const inline = (content: string) => ({ kind: 'inline', content }) as const;
export const parseTitle = (value: unknown): string => {
  if (typeof value !== 'string' || value.length === 0) throw new Error('synthetic private title validation');
  return value;
};
export const parseValues = (data: unknown) => ({ title: parseTitle((data as { title?: unknown }).title) });

export const local = defineLocalTemplate({
  kind: 'handlebars',
  revision: 'rev1',
  defaults: { from: FROM },
  subject: inline(' Hello {{title}} '),
  html: inline('<p>{{title}}</p>'),
  text: inline('Hello {{title}}\n'),
  parseInput: parseTitle,
  parseData: parseValues,
  prepare: (title) => ({ to: [TO], values: { title } }),
});

export const remote = defineSendGridTemplate({
  kind: 'sendgrid',
  revision: 'rev1',
  defaults: { from: FROM },
  templateId: TEMPLATE_ID,
  parseInput: parseTitle,
  parseData: parseValues,
  prepare: async (title) => ({ to: [TO], values: { title } }),
});

export const command = {
  templateKey: 'local',
  key: { kind: 'single', idempotencyKey: 'command_1' },
  input: '<a>&"',
  provider: SMTP,
  intent: { id: '1', type: 'test' },
} as const;
export const remoteCommand = { ...command, templateKey: 'remote', provider: SENDGRID } as const;

/** V1 outbox emitted by the registry at 971344c230ab for SCOPE and remoteCommand using ManualClock. */
export const LEGACY_SENDGRID_OUTBOX = {
  version: 1,
  scope: 'Tenant-1',
  key: { kind: 'single', idempotencyKey: 'command_1' },
  scheduleAt: null,
  intentHash: '3aecd86ce199b0da77a7e84d128fb19a1e04f92a138d00f592c4ea83d3c3f91d',
  fingerprint: '10440f326cd0b6f4c810c6809ac5c2bfe922de9254bb382af362653b07b35929',
  snapshotHash: 'cf50b72f3e106904277982dfec8a09bfea322925f45c8629824b5da659c3dad3',
  snapshot: {
    version: 1,
    template: { key: 'remote', revision: 'rev1' },
    preparedAt: 1_700_000_000_000,
    expiresAt: 1_700_086_400_000,
    kind: 'sendgrid',
    provider: { kind: 'sendgrid', key: 'sg-profile', mode: 'sandbox' },
    envelope: {
      from: { address: 'sender@example.invalid', name: 'Synthetic sender' },
      to: [{ address: 'Receiver@xn--example.invalid' }],
      cc: [],
      bcc: [],
    },
    priority: 0,
    attachments: [],
    correlation: {},
    templateId: 'd-a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1',
    data: { title: '<a>&"' },
  },
} as const satisfies PreparedEmailCommand;

/** SMTP counterpart captured on 2a9cfc01 for SCOPE and command using ManualClock. */
export const LEGACY_SMTP_OUTBOX = {
  version: 1,
  scope: SCOPE,
  key: command.key,
  scheduleAt: null,
  intentHash: '3aecd86ce199b0da77a7e84d128fb19a1e04f92a138d00f592c4ea83d3c3f91d',
  fingerprint: 'ff383ce2e3ad0a904991ee24e32d7845353553e95e74e689062a53b66190b05d',
  snapshotHash: '21e5753008db6e0cbfcebb10e6b93d08c7840a0fa463e248eaa83c4cda47aee2',
  snapshot: {
    version: 1,
    template: { key: 'local', revision: 'rev1' },
    preparedAt: NOW,
    expiresAt: 1_700_086_400_000,
    kind: 'smtp',
    provider: SMTP,
    envelope: { from: FROM, to: [TO], cc: [], bcc: [] },
    priority: 0,
    attachments: [],
    correlation: {},
    subject: ' Hello <a>&" ',
    html: '<p>&lt;a&gt;&amp;&quot;</p>',
    text: 'Hello <a>&"\n',
  },
} as const satisfies PreparedEmailCommand;

export function deferred<T>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((yes, no) => {
    resolve = yes;
    reject = no;
  });
  return { promise, resolve, reject };
}

export class ManualClock implements EmailClock {
  wall = NOW;
  ticks = 0;
  readonly waits: number[] = [];
  readonly timers = new Set<{ at: number; finish: () => void }>();

  now() {
    return this.wall;
  }

  monotonicNow() {
    return this.ticks;
  }

  sleep(ms: number, signal: AbortSignal): Promise<void> {
    this.waits.push(ms);
    return new Promise((resolve, reject) => {
      const finish = () => {
        this.timers.delete(timer);
        signal.removeEventListener('abort', abort);
        resolve();
      };
      const abort = () => {
        this.timers.delete(timer);
        signal.removeEventListener('abort', abort);
        reject(signal.reason);
      };
      const timer = { at: this.ticks + ms, finish };
      if (signal.aborted) return abort();
      this.timers.add(timer);
      signal.addEventListener('abort', abort, { once: true });
    });
  }

  advance(ms: number): void {
    this.ticks += ms;
    for (const timer of this.timers) if (timer.at <= this.ticks) timer.finish();
  }
}
