// Compile-only checks for the public SES preparation and evidence contracts.
import { expectTypeOf } from 'vitest';
import {
  createEmailTemplateRegistry,
  defineSesHtmlTemplate,
  type ConfiguredEmailProvider,
  type EmailProvider,
  type EmailSnapshot,
  type PrepareContext,
  type ProviderResult,
  type SesHtmlPreparedFields,
  type SesHtmlTemplate,
  type SesSnapshot,
  type TemplateMap,
} from '../../src';
import { SENDGRID, SMTP, TO } from './template-fixtures';

const provider = { kind: 'ses', key: 'ses-profile', mode: 'live' } as const;
const fields = { to: [TO], subject: 'Receipt', html: '<p>Receipt</p>' } satisfies SesHtmlPreparedFields;
const named = { ...TO, name: 'Named mailbox' };
const receipt = defineSesHtmlTemplate({
  kind: 'ses-html',
  revision: 'v1',
  defaults: { from: TO },
  parseInput(value) {
    expectTypeOf(value).toEqualTypeOf<unknown>();
    if (typeof value !== 'number') throw new Error('Expected a numeric receipt ID');
    return value;
  },
  async prepare(input, context) {
    expectTypeOf(input).toEqualTypeOf<number>();
    expectTypeOf(context).toEqualTypeOf<PrepareContext>();
    return { ...fields, text: `Receipt ${input}` };
  },
});
const command = {
  templateKey: 'receipt',
  provider,
  input: 42,
  intent: { receiptId: 42 },
  key: { kind: 'single', idempotencyKey: 'receipt-42' },
} as const;

export function verifySesPreparation() {
  expectTypeOf(receipt).toEqualTypeOf<SesHtmlTemplate<number>>();
  const registry = createEmailTemplateRegistry({ receipt });
  void registry.prepare('scope', command);
  // @ts-expect-error The helper uses parseInput for command input.
  void registry.prepare('scope', { ...command, input: '42' });
  // @ts-expect-error A SendGrid ref cannot prepare an SES template.
  void registry.prepare('scope', { ...command, provider: SENDGRID });
  // @ts-expect-error An SMTP ref cannot prepare an SES template.
  void registry.prepare('scope', { ...command, provider: SMTP });
  // @ts-expect-error SES uses live mode.
  void registry.prepare('scope', { ...command, provider: { ...provider, mode: 'sandbox' } });

  const raw = createEmailTemplateRegistry({
    raw: {
      kind: 'ses-html',
      revision: 'v2',
      parseInput(value) {
        expectTypeOf(value).toEqualTypeOf<unknown>();
        return Boolean(value);
      },
      prepare(input, context) {
        expectTypeOf(context).toEqualTypeOf<PrepareContext>();
        return { ...fields, html: String(input) };
      },
    },
  });
  expectTypeOf<Parameters<typeof raw.prepare>[1]['input']>().toEqualTypeOf<boolean>();
  void raw.prepare('scope', { ...command, templateKey: 'raw', input: true });
  // @ts-expect-error A raw definition still supplies the parsed input type.
  void raw.prepare('scope', { ...command, templateKey: 'raw' });
  // @ts-expect-error The registry checks raw prepare callbacks against the associated parser.
  createEmailTemplateRegistry({ receipt: { ...receipt, prepare: (input: string) => ({ ...fields, html: input }) } });

  const widened: TemplateMap = { receipt };
  const widenedRegistry = createEmailTemplateRegistry(widened);
  expectTypeOf<Parameters<typeof widenedRegistry.prepare>[1]['input']>().toEqualTypeOf<unknown>();
  void widenedRegistry.prepare('scope', command);
  // @ts-expect-error Widening cannot make a sandbox SES profile valid.
  void widenedRegistry.prepare('scope', { ...command, provider: { ...provider, mode: 'sandbox' } });
}

export function verifySesAddressesAndContent(snapshot: EmailSnapshot) {
  expectTypeOf({ ...fields, from: named }).not.toMatchTypeOf<SesHtmlPreparedFields>();
  expectTypeOf({ ...fields, replyTo: named }).not.toMatchTypeOf<SesHtmlPreparedFields>();
  expectTypeOf({ ...fields, to: [named] }).not.toMatchTypeOf<SesHtmlPreparedFields>();
  expectTypeOf({ ...fields, cc: [named] }).not.toMatchTypeOf<SesHtmlPreparedFields>();
  expectTypeOf({ ...fields, bcc: [named] }).not.toMatchTypeOf<SesHtmlPreparedFields>();
  expectTypeOf({ ...fields, to: [], cc: [TO] }).toMatchTypeOf<SesHtmlPreparedFields>();
  expectTypeOf({ ...fields, text: undefined }).not.toMatchTypeOf<SesHtmlPreparedFields>();
  expectTypeOf({ ...fields, values: {} }).not.toMatchTypeOf<SesHtmlPreparedFields>();
  // @ts-expect-error Template From defaults use address-only mailboxes.
  defineSesHtmlTemplate({ ...receipt, defaults: { from: named } });
  // @ts-expect-error Template Reply-To defaults use address-only mailboxes.
  defineSesHtmlTemplate({ ...receipt, defaults: { replyTo: named } });
  // @ts-expect-error Final HTML definitions do not have a hosted data parser.
  defineSesHtmlTemplate({ ...receipt, parseData: () => ({}) });
  if (snapshot.kind === 'ses') {
    expectTypeOf(snapshot).toEqualTypeOf<SesSnapshot>();
    expectTypeOf(snapshot.provider).toEqualTypeOf<SesSnapshot['provider']>();
    expectTypeOf(snapshot.html).toEqualTypeOf<string>();
    expectTypeOf({ ...snapshot, envelope: { ...snapshot.envelope, from: named } }).not.toMatchTypeOf<SesSnapshot>();
    expectTypeOf({ ...snapshot, templateId: 'hosted', data: {} }).not.toMatchTypeOf<SesSnapshot>();
  }
}

export function verifySesProviderEvidence() {
  const accepted = {
    outcome: 'accepted',
    reason: 'ses_accepted',
    stage: 'http',
    retry: 'never',
    providerMessageId: 'test-message-id',
  } as const satisfies ProviderResult;
  const profile: EmailProvider<SesSnapshot> = { ref: provider, prepare: () => ({ submit: async () => accepted }) };
  expectTypeOf(profile).toMatchTypeOf<ConfiguredEmailProvider>();
  const { providerMessageId, ...withoutId } = accepted;
  expectTypeOf(withoutId).not.toMatchTypeOf<ProviderResult>();
  expectTypeOf({ ...accepted, messageId: '<smtp@example.invalid>' }).not.toMatchTypeOf<ProviderResult>();
  expectTypeOf({ ...accepted, recipients: [] }).not.toMatchTypeOf<ProviderResult>();
  expectTypeOf({ ...accepted, outcome: 'validated' as const }).not.toMatchTypeOf<ProviderResult>();
  const throttled = { outcome: 'rejected', reason: 'ses_throttled', stage: 'http', retry: 'safe_transient' } as const;
  expectTypeOf({ ...throttled, retryHint: { delayMs: 500 } }).toMatchTypeOf<ProviderResult>();
  expectTypeOf({ ...throttled, retryHint: {} }).not.toMatchTypeOf<ProviderResult>();
  expectTypeOf({ ...throttled, providerMessageId }).not.toMatchTypeOf<ProviderResult>();
}
