// Compile-only public API checks. This file is included by the package typecheck, not Vitest.
import { expectTypeOf } from 'vitest';
import {
  createEmailBatchAdmission,
  createEmailBatchService,
  createEmailRelay,
  createEmailTemplateRegistry,
  createEmailService,
  createMemoryEmailStore,
  defineLocalTemplate,
  defineSendGridHtmlTemplate,
  defineSendGridTemplate,
  type EmailCommand,
  type AdmissionResult,
  type EmailBatchItem,
  type EmailBatchResult,
  type EmailBatchService,
  type EmailRelay,
  type EmailRunReport,
  type EmailService,
  type EmailTemplateRegistry,
  type EmailWorker,
  type LocalTemplateConfig,
  type PrepareContext,
  type PreparedEmailCommand,
  type ProviderRef,
  type SendGridHtmlPreparedFields,
  type SendGridHtmlTemplate,
  type TemplateCommand,
  type TemplateDefinitions,
  type TemplateMap,
} from '../../src';

const to = [{ address: 'recipient@example.invalid' }];
const definitions = {
  welcome: defineLocalTemplate({
    kind: 'handlebars',
    revision: 'v1',
    subject: { kind: 'inline', content: '{{name}}' },
    text: { kind: 'inline', content: 'Hello {{name}}' },
    parseInput(input) {
      if (!input || typeof input !== 'object' || !('userId' in input) || typeof input.userId !== 'string') {
        throw new Error('Expected a user ID');
      }
      return { userId: input.userId };
    },
    parseData: (data) => ({ name: String(data) }),
    prepare(input, context) {
      expectTypeOf(input).toEqualTypeOf<{ userId: string }>();
      expectTypeOf(context).toEqualTypeOf<PrepareContext>();
      return { to, values: { name: input.userId } };
    },
  }),
  receipt: defineSendGridTemplate({
    kind: 'sendgrid',
    revision: 'v2',
    templateId: `d-${'a'.repeat(32)}`,
    parseInput(input) {
      if (typeof input !== 'number') throw new Error('Expected cents');
      return input;
    },
    parseData: (data) => ({ cents: Number(data) }),
    async prepare(input) {
      expectTypeOf(input).toEqualTypeOf<number>();
      return { to, values: { cents: input } };
    },
  }),
  invoice: defineSendGridHtmlTemplate({
    kind: 'sendgrid-html',
    revision: 'v1',
    parseInput(input) {
      if (!input || typeof input !== 'object' || !('invoiceId' in input) || typeof input.invoiceId !== 'number') {
        throw new Error('Expected a numeric invoice ID');
      }
      return { invoiceId: input.invoiceId };
    },
    async prepare(input, context) {
      expectTypeOf(input).toEqualTypeOf<{ invoiceId: number }>();
      expectTypeOf(context).toEqualTypeOf<PrepareContext>();
      return { to, subject: `Invoice ${input.invoiceId}`, html: `<p>Invoice ${input.invoiceId}</p>` };
    },
  }),
} satisfies TemplateMap;

expectTypeOf<ReturnType<typeof definitions.welcome.parseData>>().toEqualTypeOf<{ name: string }>();
expectTypeOf<ReturnType<typeof definitions.receipt.parseData>>().toEqualTypeOf<{ cents: number }>();
expectTypeOf(definitions.invoice).toEqualTypeOf<SendGridHtmlTemplate<{ invoiceId: number }>>();
const checked: TemplateDefinitions<typeof definitions> = definitions;
const registry = createEmailTemplateRegistry(checked);
const widened: TemplateMap = definitions;
const checkedWidened: TemplateDefinitions<TemplateMap> = widened;
const widenedRegistry = createEmailTemplateRegistry(checkedWidened);
expectTypeOf(widenedRegistry).toMatchTypeOf<EmailTemplateRegistry<TemplateMap>>();
expectTypeOf<Parameters<typeof widenedRegistry.prepare>[1]['input']>().toEqualTypeOf<unknown>();
const welcome = {
  templateKey: 'welcome',
  provider: { kind: 'smtp', key: 'smtp-profile', mode: 'live' },
  intent: { userId: '1' },
  input: { userId: '1' },
} satisfies TemplateCommand<typeof definitions>;
const receipt = {
  templateKey: 'receipt',
  provider: { kind: 'sendgrid', key: 'sendgrid-profile', mode: 'sandbox' },
  intent: 200,
  input: 200,
} satisfies TemplateCommand<typeof definitions>;
const invoice = {
  templateKey: 'invoice',
  provider: { kind: 'sendgrid', key: 'sendgrid-profile', mode: 'live' },
  intent: { invoiceId: 42 },
  input: { invoiceId: 42 },
} satisfies TemplateCommand<typeof definitions>;
const key = { kind: 'single', idempotencyKey: 'command1' } as const;

expectTypeOf<ReturnType<typeof createEmailService>>().toEqualTypeOf<EmailService<TemplateMap>>();
expectTypeOf<ReturnType<typeof createEmailBatchService>>().toEqualTypeOf<EmailBatchService<TemplateMap>>();

export function verifySharedCommands(accept: (command: TemplateCommand<TemplateMap>) => void) {
  expectTypeOf<TemplateCommand<TemplateMap>['provider']>().toEqualTypeOf<ProviderRef>();
  expectTypeOf<TemplateCommand<TemplateMap>['input']>().toEqualTypeOf<unknown>();
  accept(welcome);
  accept(receipt);
  accept(invoice);
  accept({ ...receipt, provider: { ...receipt.provider, mode: 'live' } });
  void widenedRegistry.prepare('scope', { ...invoice, key });
  // @ts-expect-error A widened map still cannot use SMTP in sandbox mode.
  accept({ ...welcome, provider: { ...welcome.provider, mode: 'sandbox' } });
  // @ts-expect-error SendGrid only supports live and sandbox modes.
  accept({ ...receipt, provider: { ...receipt.provider, mode: 'preview' } });
  // @ts-expect-error The definition kind is not a provider ref kind.
  accept({ ...invoice, provider: { ...invoice.provider, kind: 'sendgrid-html' } });
}

export function verifyCommandDiscriminant(cmd: EmailCommand<typeof definitions>) {
  if (cmd.templateKey === 'receipt') {
    expectTypeOf(cmd.input).toEqualTypeOf<number>();
    expectTypeOf(cmd.provider.kind).toEqualTypeOf<'sendgrid'>();
  } else if (cmd.templateKey === 'invoice') {
    expectTypeOf(cmd.input).toEqualTypeOf<{ invoiceId: number }>();
    expectTypeOf(cmd.provider).toEqualTypeOf<Extract<ProviderRef, { kind: 'sendgrid' }>>();
  } else {
    expectTypeOf(cmd.input).toEqualTypeOf<{ userId: string }>();
    expectTypeOf(cmd.provider.kind).toEqualTypeOf<'smtp'>();
  }
}

export function verifyPreparation() {
  expectTypeOf(registry.prepare('scope', { ...welcome, key })).toEqualTypeOf<Promise<PreparedEmailCommand>>();
  void registry.prepare('scope', { ...receipt, key });
  void registry.prepare('scope', { ...invoice, key });
  void registry.prepare('scope', { ...invoice, key, provider: { ...invoice.provider, mode: 'sandbox' } });
  // @ts-expect-error A receipt's input cannot be used with the local template key.
  void registry.prepare('scope', { ...welcome, key, input: receipt.input });
  // @ts-expect-error The hosted template accepts a number, not a raw numeric string.
  void registry.prepare('scope', { ...receipt, key, input: '200' });
  // @ts-expect-error Even a live SendGrid profile cannot be used for a local template.
  void registry.prepare('scope', { ...welcome, key, provider: { ...receipt.provider, mode: 'live' } });
  // @ts-expect-error SendGrid requires the SendGrid discriminant, not SMTP.
  void registry.prepare('scope', { ...receipt, key, provider: welcome.provider });
  // @ts-expect-error An SMTP profile cannot use sandbox mode.
  void registry.prepare('scope', { ...welcome, key, provider: { ...welcome.provider, mode: 'sandbox' } });
  // @ts-expect-error The HTML preparer's key requires its parsed business input.
  void registry.prepare('scope', { ...invoice, key, input: receipt.input });
  // @ts-expect-error HTML preparation still uses a SendGrid provider ref.
  void registry.prepare('scope', { ...invoice, key, provider: welcome.provider });
  // @ts-expect-error SendGrid only supports live and sandbox modes.
  void registry.prepare('scope', { ...invoice, key, provider: { ...invoice.provider, mode: 'preview' } });
  // @ts-expect-error The template key must exist in this registry.
  registry.invalidate('unknown-template');
}

export async function verifyAdmission() {
  const service = createEmailService({ scope: 'scope', store: createMemoryEmailStore(), registry });
  expectTypeOf(service.enqueue({ ...welcome, key })).toEqualTypeOf<Promise<AdmissionResult>>();
  void service.enqueue({ ...receipt, key });
  void service.enqueue({ ...invoice, key });
  // @ts-expect-error Admission must preserve the registry's inferred business input for each key.
  void service.enqueue({ ...welcome, key, input: receipt.input });
  // @ts-expect-error Admission must preserve the registry's provider kind for each key.
  void service.enqueue({ ...receipt, key, provider: welcome.provider });
  // @ts-expect-error Admission uses the HTML key's parsed input.
  void service.enqueue({ ...invoice, key, input: { invoiceId: '42' } });
  // @ts-expect-error Admission of HTML still requires a SendGrid provider ref.
  void service.enqueue({ ...invoice, key, provider: welcome.provider });
  // @ts-expect-error Unknown key in the selected registry.
  void service.enqueue({ ...welcome, key, templateKey: 'unknown-template' });
  const prepared = await registry.prepare('scope', { ...welcome, key });
  const result = await service.enqueuePrepared(prepared);
  // @ts-expect-error The public summary is readonly.
  result.job.key.kind = 'batch';
}

export async function verifyBatch(worker: EmailWorker) {
  const service = createEmailService({ scope: 'scope', store: createMemoryEmailStore(), registry });
  const batch = createEmailBatchService({ service, worker });
  const items = [
    { itemId: 'welcome', command: welcome },
    { itemId: 'receipt', command: receipt },
    { itemId: 'invoice', command: invoice },
  ] as const satisfies readonly EmailBatchItem<typeof definitions>[];
  expectTypeOf(batch.enqueueBatch({ batchId: 'mixed', items })).toEqualTypeOf<Promise<EmailBatchResult>>();
  expectTypeOf(batch.run()).toEqualTypeOf<Promise<EmailRunReport>>();
  // @ts-expect-error Combined batch service still requires a worker.
  createEmailBatchService({ service });
  // @ts-expect-error Scope comes from the two bound objects; no new combined options.
  createEmailBatchService({ service, worker, scope: 'scope' });
  void batch.enqueueBatch({
    batchId: 'wrong-input',
    // @ts-expect-error Batch preserves the inferred input for each template key.
    items: [{ itemId: 'welcome', command: { ...welcome, input: receipt.input } }],
  });
  void batch.enqueueBatch({
    batchId: 'wrong-provider',
    // @ts-expect-error Batch preserves the kind of each template's provider.
    items: [{ itemId: 'receipt', command: { ...receipt, provider: welcome.provider } }],
  });
  void batch.enqueueBatch({
    batchId: 'wrong-html-input',
    // @ts-expect-error Batch preserves the parsed input for the HTML key.
    items: [{ itemId: 'invoice', command: { ...invoice, input: receipt.input } }],
  });
  void batch.enqueueBatch({
    batchId: 'wrong-html-provider',
    // @ts-expect-error Batch preserves the SendGrid provider kind for the HTML key.
    items: [{ itemId: 'invoice', command: { ...invoice, provider: welcome.provider } }],
  });
  void batch.enqueueBatch({
    batchId: 'caller-key',
    // @ts-expect-error The caller supplies itemId, not a command admission key.
    items: [{ itemId: 'welcome', command: { ...welcome, key } }],
  });
  const result = await batch.enqueueBatch({ batchId: 'mixed', items });
  // @ts-expect-error The ordered result list is readonly.
  result.items.reverse();
  // @ts-expect-error Counts are readonly.
  result.counts.enqueued = 10;
  for (const item of result.items) {
    if (item.status === 'enqueued' || item.status === 'replayed') {
      // @ts-expect-error Summaries do not expose snapshots.
      void item.job.snapshot;
    } else if (item.status === 'not_started') {
      // @ts-expect-error Unstarted items have no diagnostic error.
      void item.code;
    }
  }
}

export function verifyAdmissionOnly(prepared: PreparedEmailCommand) {
  const scope = 'scope';
  const store = createMemoryEmailStore();
  // @ts-expect-error Combined service still requires its registry.
  createEmailService({ scope, store });
  // @ts-expect-error Combined service still rejects unknown configuration.
  createEmailService({ scope, store, registry, providers: [] });
  const service = createEmailService({ scope, store, registry });
  const admission = createEmailBatchAdmission({ service });
  const wrapped = createEmailBatchAdmission({ service: { scope, enqueue: service.enqueue } });
  for (const batch of [admission, wrapped]) {
    expectTypeOf<keyof typeof batch>().toEqualTypeOf<'enqueueBatch'>();
    void batch.enqueueBatch({
      batchId: 'mixed',
      items: [
        { itemId: 'welcome', command: welcome },
        { itemId: 'invoice', command: invoice },
      ],
    });
    // @ts-expect-error Producer admission preserves the input for the local template key.
    void batch.enqueueBatch({ batchId: 'example', items: [{ itemId: 'x', command: { ...welcome, input: 200 } }] });
    const command = { ...receipt, provider: welcome.provider };
    // @ts-expect-error Producer admission preserves the provider kind for the hosted template key.
    void batch.enqueueBatch({ batchId: 'example', items: [{ itemId: 'x', command }] });
  }

  const relay = createEmailRelay({ scope, store: { findAdmission: store.findAdmission, insert: store.insert } });
  expectTypeOf(relay).toEqualTypeOf<EmailRelay>();
  expectTypeOf<keyof typeof relay>().toEqualTypeOf<'enqueuePrepared'>();
  expectTypeOf(relay.enqueuePrepared(prepared)).toEqualTypeOf<Promise<AdmissionResult>>();
  // @ts-expect-error The relay requires a complete prepared snapshot, not a template command.
  void relay.enqueuePrepared({ ...welcome, key });
  // @ts-expect-error The relay does not take a registry.
  createEmailRelay({ scope, store, registry });
}

const localConfig = {
  kind: 'handlebars',
  subject: { kind: 'inline', content: 'Subject' },
  text: { kind: 'inline', content: 'Body' },
} satisfies LocalTemplateConfig;

export function verifyParserConsistency() {
  defineLocalTemplate({
    ...localConfig,
    revision: 'v1',
    parseInput: String,
    parseData: () => ({ count: 1 }),
    // @ts-expect-error Data comes from parseData; prepare is not another source of inference.
    prepare: () => ({ values: { count: '1' }, to }),
  });
  defineSendGridTemplate({
    kind: 'sendgrid',
    templateId: `d-${'a'.repeat(32)}`,
    revision: 'v1',
    parseInput: Number,
    parseData: () => ({ count: 1 }),
    // @ts-expect-error Input comes from parseInput; a string preparer cannot handle it.
    prepare: (input: string) => ({ values: { count: input.length }, to }),
  });
  const raw = { bad: { ...definitions.receipt, prepare: () => ({ values: { wrong: true }, to }) } };
  // @ts-expect-error The mapped registry constraint catches inconsistent raw definitions too.
  createEmailTemplateRegistry(raw);
  const rawInput = {
    bad: { ...definitions.receipt, prepare: (input: string) => ({ values: { cents: input.length }, to }) },
  };
  // @ts-expect-error The mapped registry constraint catches incorrect raw input callbacks.
  createEmailTemplateRegistry(rawInput);
  const rawLocalData = { bad: { ...definitions.welcome, prepare: () => ({ values: { wrong: true }, to }) } };
  // @ts-expect-error The local template still has to prepare data compatible with parseData.
  createEmailTemplateRegistry(rawLocalData);
  const rawHtmlInput = {
    bad: { ...definitions.invoice, prepare: (input: string) => ({ subject: 'Invoice', html: input, to }) },
  };
  // @ts-expect-error The HTML preparer must accept the input returned by parseInput.
  createEmailTemplateRegistry(rawHtmlInput);
  defineSendGridHtmlTemplate({
    ...definitions.invoice,
    parseInput: Number,
    // @ts-expect-error The HTML helper uses parseInput alone to infer the input type.
    prepare: (input: string) => ({ subject: 'Invoice', html: input, to }),
  });
}

export function verifyRawDefinitions() {
  const raw = createEmailTemplateRegistry({
    local: {
      ...localConfig,
      revision: 'v1',
      parseInput: String,
      parseData: (value) => ({ count: Number(value) }),
      prepare(input, context) {
        expectTypeOf(context).toEqualTypeOf<PrepareContext>();
        return { to, values: { count: Number(input) } };
      },
    },
    hosted: {
      kind: 'sendgrid',
      revision: 'v1',
      templateId: definitions.receipt.templateId,
      parseInput: Number,
      parseData: (value) => ({ cents: Number(value) }),
      prepare(input: number) {
        return { to, values: { cents: input } };
      },
    },
    html: {
      kind: 'sendgrid-html',
      revision: 'v1',
      parseInput(value) {
        expectTypeOf(value).toEqualTypeOf<unknown>();
        return Boolean(value);
      },
      prepare(input, context) {
        expectTypeOf(context).toEqualTypeOf<PrepareContext>();
        return { to, subject: 'Invoice', html: String(input) };
      },
    },
  });
  type RawCommand = Parameters<typeof raw.prepare>[1];
  expectTypeOf<Extract<RawCommand, { templateKey: 'local' }>['input']>().toEqualTypeOf<string>();
  expectTypeOf<Extract<RawCommand, { templateKey: 'hosted' }>['input']>().toEqualTypeOf<number>();
  expectTypeOf<Extract<RawCommand, { templateKey: 'html' }>['input']>().toEqualTypeOf<boolean>();
  void raw.prepare('scope', { ...invoice, templateKey: 'html', input: true, key });
  // @ts-expect-error A raw HTML definition still infers command input from parseInput.
  void raw.prepare('scope', { ...invoice, templateKey: 'html', key });
  // @ts-expect-error A raw HTML definition still requires a SendGrid provider ref.
  void raw.prepare('scope', { ...invoice, templateKey: 'html', input: true, provider: welcome.provider, key });
}

export function verifyHtmlFields() {
  const definition = definitions.invoice;
  const withId = { ...definition, templateId: definitions.receipt.templateId };
  const withParser = { ...definition, parseData: definitions.receipt.parseData };
  const withSource = { ...definition, html: localConfig.subject };
  // @ts-expect-error A final HTML definition cannot select a hosted template ID.
  defineSendGridHtmlTemplate(withId);
  // @ts-expect-error A final HTML definition has no data parser.
  defineSendGridHtmlTemplate(withParser);
  // @ts-expect-error The HTML string belongs in the prepare result, not a template source.
  defineSendGridHtmlTemplate(withSource);

  const check = (fields: SendGridHtmlPreparedFields) => fields;
  const output = { to, subject: 'Invoice', html: '<p>Invoice</p>' };
  const withValues = { ...output, values: {} };
  const withData = { ...output, data: {} };
  const withOutputId = { ...output, templateId: withId.templateId };
  check(output);
  check({ ...output, text: 'Invoice' });
  // @ts-expect-error Omit text when no plain text was prepared.
  check({ ...output, text: undefined });
  // @ts-expect-error A final HTML result cannot contain template values.
  check(withValues);
  // @ts-expect-error A final HTML result cannot contain template data.
  check(withData);
  // @ts-expect-error A final HTML result cannot have a hosted template ID.
  check(withOutputId);
  // @ts-expect-error The registry, not the prepare callback, tags the snapshot.
  check({ ...output, contentKind: 'html' });
}
