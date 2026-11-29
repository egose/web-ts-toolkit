import { SendEmailCommand } from '@aws-sdk/client-sesv2';
import type { EmailProvider, PreparedEmailSubmission, ProviderSubmission, SesSnapshot } from '../../contracts/provider';
import { readProviderResult } from '../../internal/attempt-codecs';
import { requireCallback } from '../../internal/callbacks';
import { readProviderCall, readProviderSubmission } from '../../internal/provider-preparation';
import { identifier, invalid, readRecord } from '../../internal/validation';
import type { HttpsIo } from '../https';
import { readSesIdentity } from './credentials';
import { readSesRoute } from './request';
import { createSesSubmit } from './submit';

function content(data: string) {
  return { Data: data, Charset: 'UTF-8' };
}

function buildCommand({ snapshot, attachments, attemptId }: ProviderSubmission<SesSnapshot>): SendEmailCommand {
  const { from, to, cc, bcc, replyTo } = snapshot.envelope;
  return new SendEmailCommand({
    FromEmailAddress: from.address,
    Destination: {
      ...(to.length ? { ToAddresses: to.map(({ address }) => address) } : {}),
      ...(cc.length ? { CcAddresses: cc.map(({ address }) => address) } : {}),
      ...(bcc.length ? { BccAddresses: bcc.map(({ address }) => address) } : {}),
    },
    ...(replyTo ? { ReplyToAddresses: [replyTo.address] } : {}),
    Content: {
      Simple: {
        Subject: content(snapshot.subject),
        Body: {
          Html: content(snapshot.html),
          ...(snapshot.text === undefined ? {} : { Text: content(snapshot.text) }),
        },
        ...(attachments.length
          ? {
              Attachments: attachments.map(({ ref, bytes }) => ({
                FileName: ref.filename,
                ContentType: ref.contentType,
                RawContent: bytes,
                ContentDisposition: 'ATTACHMENT',
                ContentTransferEncoding: 'BASE64',
              })),
            }
          : {}),
      },
    },
    EmailTags: [{ Name: 'email-service-attempt-id', Value: attemptId }],
  });
}

/** Internal TLS fixture injection only. */
export function createSesProfile(options: unknown, io?: HttpsIo): EmailProvider<SesSnapshot> {
  const code = 'invalid_config';
  const raw = readRecord(options, ['key', 'region', 'credentials'], [], code);
  const ref = Object.freeze({ kind: 'ses', key: identifier(raw.key, code), mode: 'live' } as const);
  const route = readSesRoute(raw.region);
  const source =
    typeof raw.credentials === 'function' ? requireCallback(raw.credentials) : readSesIdentity(raw.credentials);
  const submitCommand = createSesSubmit(route, source, io);
  const provider: EmailProvider<SesSnapshot> = {
    ref,
    prepare(input) {
      const prepared = readProviderSubmission(input, ref);
      const {
        attemptId,
        snapshot: { envelope },
      } = prepared;
      let pending: SendEmailCommand | undefined = buildCommand(prepared);
      return Object.freeze({
        async submit(context) {
          if (!pending) invalid('closed');
          const call = readProviderCall(context);
          const command = pending;
          pending = undefined;
          const result = await submitCommand(command, call);
          return readProviderResult(result, ref, attemptId, envelope);
        },
      } satisfies PreparedEmailSubmission);
    },
  };
  return Object.freeze(provider);
}
