import type {
  AttachmentRef,
  Awaitable,
  CallOptions,
  Correlation,
  EmailAdmissionKey,
  EmailClock,
  EmailEnvelope,
  EmailScope,
  JsonObject,
  JsonValue,
  PreparedEmailCommand,
  ProviderRef,
  SesEnvelope,
  SmtpCapacity,
  UnixMs,
} from './message';

export type PrepareContext = {
  readonly scope: EmailScope;
  readonly key: EmailAdmissionKey;
  readonly templateKey: string;
  readonly provider: ProviderRef;
  readonly now: UnixMs;
  readonly signal: AbortSignal;
};

/** Host-generated fields. Only From and Reply-To can come from template defaults. */
export type PreparedFields<D extends JsonObject> = Partial<EmailEnvelope> & {
  values: D;
  /**
   * Unix ms; defaults to 24 hours from preparation. Must be strictly after preparation and
   * `scheduleAt` (if given), and at most 30 days from preparation. Frozen in the snapshot.
   */
  expiresAt?: UnixMs;
  priority?: number;
  attachments?: readonly AttachmentRef[];
  correlation?: Correlation;
};

/** Host-rendered SendGrid content with the usual envelope and delivery fields. */
export type SendGridHtmlPreparedFields = Omit<PreparedFields<JsonObject>, 'values'> & {
  /** Nonblank, header-safe subject, at most 512 UTF-8 bytes. */
  subject: string;
  /** Final, nonempty HTML, at most 512 KiB in UTF-8. */
  html: string;
  /** Omit for HTML-only mail; when supplied, nonempty and at most 256 KiB in UTF-8. */
  text?: string;
  values?: never;
  templateId?: never;
  data?: never;
  contentKind?: never;
};

/** Final SES content and delivery fields. All mailboxes, including From and Reply-To, are address-only. */
export type SesHtmlPreparedFields = Omit<PreparedFields<JsonObject>, keyof EmailEnvelope | 'values'> &
  Partial<SesEnvelope> & {
    /** Nonblank, header-safe subject, at most 512 UTF-8 bytes. */
    subject: string;
    /** Final, nonempty HTML, at most 512 KiB in UTF-8. */
    html: string;
    /** Omit for HTML-only mail; when supplied, nonempty and at most 256 KiB in UTF-8. */
    text?: string;
    values?: never;
    templateId?: never;
    data?: never;
    contentKind?: never;
  };

/** Trusted, explicitly configured content. Do not derive file paths from command input. */
export type LocalSource =
  | { kind: 'inline'; content: string }
  | { kind: 'file'; path: string }
  | { kind: 'async'; load: (context: { signal: AbortSignal }) => Awaitable<string> };

export type TemplateDefinition<I, D extends JsonObject> = {
  revision: string;
  defaults?: Pick<Partial<EmailEnvelope>, 'from' | 'replyTo'>;
  /**
   * Validate the command's declared input shape synchronously at runtime.
   * The return type defines what callers supply as `command.input`; normalize message values in `prepare`.
   */
  parseInput: (input: unknown) => I;
  /** Synchronously validate or normalize a detached JSON object. Return a new object to change it. */
  parseData: (data: unknown) => D;
  /** May run again after a crash or overlapping admission misses; keep side effects idempotent. */
  prepare: (input: NoInfer<I>, context: PrepareContext) => Awaitable<PreparedFields<NoInfer<D>>>;
};

export type LocalTemplateConfig = {
  kind: 'handlebars';
  subject: LocalSource;
} & ({ html: LocalSource; text?: LocalSource } | { html?: LocalSource; text: LocalSource });

export type SendGridTemplateConfig = { kind: 'sendgrid'; templateId: string };
export type LocalTemplate<I, D extends JsonObject> = TemplateDefinition<I, D> & LocalTemplateConfig;
export type SendGridTemplate<I, D extends JsonObject> = TemplateDefinition<I, D> & SendGridTemplateConfig;

/** A SendGrid definition that supplies final HTML instead of using a hosted template. */
export type SendGridHtmlTemplate<I> = Omit<TemplateDefinition<I, JsonObject>, 'parseData' | 'prepare'> & {
  kind: 'sendgrid-html';
  templateId?: never;
  parseData?: never;
  subject?: never;
  html?: never;
  text?: never;
  /** May run again after a crash or overlapping admission misses; keep side effects idempotent. */
  prepare: (input: NoInfer<I>, context: PrepareContext) => Awaitable<SendGridHtmlPreparedFields>;
};

/** A live SES definition that returns final HTML, with optional plain text. */
export type SesHtmlTemplate<I> = Omit<TemplateDefinition<I, JsonObject>, 'defaults' | 'parseData' | 'prepare'> & {
  kind: 'ses-html';
  defaults?: Pick<Partial<SesEnvelope>, 'from' | 'replyTo'>;
  templateId?: never;
  parseData?: never;
  subject?: never;
  html?: never;
  text?: never;
  /** May run again after a crash or overlapping admission misses; keep side effects idempotent. */
  prepare: (input: NoInfer<I>, context: PrepareContext) => Awaitable<SesHtmlPreparedFields>;
};

// `never` lets each concrete preparer accept its own parsed input. It is not the public command input.
type TemplateMapEntry = { parseInput: (input: unknown) => unknown } & (
  | (Omit<TemplateDefinition<never, JsonObject>, 'parseInput'> & (LocalTemplateConfig | SendGridTemplateConfig))
  | Omit<SendGridHtmlTemplate<never>, 'parseInput'>
  | Omit<SesHtmlTemplate<never>, 'parseInput'>
);

export type TemplateMap = Readonly<Record<string, TemplateMapEntry>>;

type CheckedDefinition<T extends TemplateMapEntry> = TemplateMapEntry extends T
  ? T // A widened entry has already erased its concrete parser and preparer types.
  : T extends { parseData: (data: unknown) => infer D extends JsonObject }
    ? TemplateDefinition<ReturnType<T['parseInput']>, D>
    : T extends { kind: 'ses-html' }
      ? SesHtmlTemplate<ReturnType<T['parseInput']>>
      : SendGridHtmlTemplate<ReturnType<T['parseInput']>>;

export type TemplateDefinitions<T extends TemplateMap> = T & {
  [K in keyof T]: CheckedDefinition<T[K]>;
};

type ProviderByTemplateKind = {
  handlebars: Extract<ProviderRef, { kind: 'smtp' }>;
  sendgrid: Extract<ProviderRef, { kind: 'sendgrid' }>;
  'sendgrid-html': Extract<ProviderRef, { kind: 'sendgrid' }>;
  'ses-html': Extract<ProviderRef, { kind: 'ses' }>;
};

/**
 * The template key determines input and provider kind. A widened `TemplateMap` allows any `ProviderRef`.
 * `intent` describes stable business meaning, not rendered data.
 * Keep `scheduleAt` stable on replay; schedules past the default 24-hour expiry need explicit `expiresAt` in `prepare`.
 */
export type TemplateCommand<T extends TemplateMap> = {
  [K in keyof T & string]: {
    templateKey: K;
    input: ReturnType<T[K]['parseInput']>;
    provider: ProviderByTemplateKind[T[K]['kind']];
    intent: JsonValue;
    /** Earliest eligible time (Unix ms), not a timer. Must precede the snapshot expiry. */
    scheduleAt?: UnixMs;
  };
}[keyof T & string];

/** A typed command with scoped idempotency. Keep its `key` and `intent` stable when retrying admission. */
export type EmailCommand<T extends TemplateMap> = TemplateCommand<T> & { key: EmailAdmissionKey };

export type TemplateRegistryOptions = {
  /** Prepare only local SMTP messages under this binding. Use the same tuple for their admission. */
  smtpCapacity?: SmtpCapacity;
  clock?: EmailClock;
  cacheEntries?: number;
  maxPending?: number;
  /** Trusted synchronous Handlebars helpers registered only in this registry. */
  helpers?: Readonly<Record<string, (...args: unknown[]) => unknown>>;
};

export interface EmailTemplateRegistry<T extends TemplateMap> {
  readonly smtpCapacity?: SmtpCapacity;
  /**
   * Prepare a detached snapshot without using a queue or contacting a provider.
   * SMTP `message/*` and `multipart/*` attachment refs fail with `invalid_snapshot`.
   */
  prepare(scope: EmailScope, command: EmailCommand<T>, options?: CallOptions): Promise<PreparedEmailCommand>;
  /** Evict one or all compilation cache entries and fence their prior in-flight loads. */
  invalidate(templateKey?: keyof T & string): void;
}
