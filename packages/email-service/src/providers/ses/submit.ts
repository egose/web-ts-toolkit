import { SESv2Client, type SendEmailCommand } from '@aws-sdk/client-sesv2';
import { WORKER_LIMIT_BOUNDS } from '../../constants';
import type { ProviderCall, ProviderResult } from '../../contracts/provider';
import { createBudget, systemEmailClock, type OperationBudget } from '../../internal/budget';
import { CallbackSlot, runHostCallback } from '../../internal/callbacks';
import { httpsFailure, postHttps, stoppedHttps, type HttpsIo } from '../https';
import { readSesIdentity, type SesIdentity, type SesSigningCredentials } from './credentials';
import { readSignedSesPost, type SesRequestHandler, type SesRoute } from './request';
import { sesResult } from './response';

async function dispatchThroughSdk(
  command: SendEmailCommand,
  route: SesRoute,
  credentials: SesSigningCredentials,
  budget: OperationBudget,
  slot: CallbackSlot,
  io?: HttpsIo,
): Promise<ProviderResult> {
  let available = true;
  let invalidWire = false;
  let native: { exchange: ReturnType<typeof postHttps>; signature: string } | undefined;
  const handler: SesRequestHandler = {
    metadata: { handlerProtocol: 'http/1.1' },
    async handle(...[wire, options]: Parameters<SesRequestHandler['handle']>) {
      if (!available || options?.abortSignal !== budget.signal) throw new Error('Untracked SES dispatch');
      available = false;
      budget.check();
      const post = readSignedSesPost(wire, route, credentials);
      if (!post) {
        invalidWire = true;
        throw new Error('Unsupported SES signed request');
      }
      budget.check(); // Include serialization, hashing and signing in the original deadline.
      native = { exchange: postHttps(post.request, budget, io), signature: post.signature };
      const sent = await native.exchange;
      if ('failure' in sent || !sent.reply.requestWritten) throw new Error('Incomplete SES exchange');
      const { statusCode, fields, body } = sent.reply;
      const headers: Record<string, string> = Object.create(null) as Record<string, string>;
      for (const [name, value] of fields) {
        if (value !== null) headers[name] = value;
      }
      return { response: { statusCode, headers, body } };
    },
    destroy() {
      available = false;
    },
    // The client cannot change the private native transport's timeout or limits.
    updateHttpClientConfig() {},
    httpHandlerConfigs: () => ({}),
  };

  let client: SESv2Client | undefined;
  try {
    client = new SESv2Client({
      region: route.region,
      credentials: { ...credentials },
      requestHandler: handler,
      defaultsMode: 'standard',
      retryMode: 'standard',
      maxAttempts: 1,
      authSchemePreference: ['sigv4'],
      ignoreConfiguredEndpointUrls: true,
      useFipsEndpoint: false,
      useDualstackEndpoint: false,
    });
    // Remove ambient trace and host metadata before signing; keep raw SDK logging out of the attempt.
    client.middlewareStack.remove('recursionDetectionMiddleware');
    client.middlewareStack.remove('getUserAgentMiddleware');
    client.middlewareStack.remove('loggerMiddleware');
    const sdk = client;
    await runHostCallback(
      budget,
      slot,
      'invalid_config',
      () => sdk.send(command, { abortSignal: budget.signal }),
      () => undefined,
    );
  } catch {
    // The SDK's result or exception cannot establish delivery evidence independently of the native wire.
  } finally {
    available = false;
    client?.destroy();
  }

  // A cancelled SDK promise can settle before its handler. Join the owned exchange/socket before returning.
  const sent = await native?.exchange;
  if (sent && 'failure' in sent) return sent.failure;
  try {
    budget.check();
    if (sent && native) {
      const result = sesResult(sent.reply, credentials, native.signature);
      budget.check();
      return result;
    }
  } catch {
    return stoppedHttps(budget, sent ? 'http' : 'connect');
  }
  return httpsFailure('connect', invalidWire ? 'provider_configuration' : 'transport_uncertain');
}

/** Capacity belongs to the profile and remains occupied until all work for a stopped attempt settles. */
export function createSesSubmit(route: SesRoute, source: SesIdentity | (() => unknown), io?: HttpsIo) {
  const clock = io?.clock ?? systemEmailClock;
  let occupied = 0;
  return async (command: SendEmailCommand, call: ProviderCall): Promise<ProviderResult> => {
    const budget = createBudget(clock, call.timeoutMs, call.signal);
    let slot: CallbackSlot | undefined;
    try {
      if (budget.remainingMs() === 0) return stoppedHttps(budget, 'connect');
      if (occupied >= WORKER_LIMIT_BOUNDS.maxConcurrency.max) return httpsFailure('connect', 'not_transmitted');
      occupied++;
      slot = new CallbackSlot(() => occupied--);

      let identity: SesIdentity;
      try {
        identity =
          typeof source === 'function'
            ? await runHostCallback(budget, slot, 'invalid_config', source, readSesIdentity)
            : source;
        budget.check();
        if (identity.expiresAt !== undefined && identity.expiresAt <= clock.now()) {
          return httpsFailure('connect', 'provider_configuration');
        }
      } catch {
        return budget.signal.aborted
          ? stoppedHttps(budget, 'connect')
          : httpsFailure('connect', 'provider_configuration');
      }
      return await dispatchThroughSdk(command, route, identity.credentials, budget, slot, io);
    } finally {
      budget.close();
      slot?.close();
    }
  };
}
