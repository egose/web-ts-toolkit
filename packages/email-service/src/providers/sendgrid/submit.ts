import type { ProviderCall, ProviderResult, SendGridSnapshot } from '../../contracts/provider';
import { createBudget, systemEmailClock } from '../../internal/budget';
import { postHttps, type HttpsIo } from '../https';
import { sendGridResult } from './response';

const HOST = 'api.sendgrid.com';
const PATH = '/v3/mail/send';

export async function submitSendGrid(
  mode: SendGridSnapshot['provider']['mode'],
  apiKey: string,
  body: Buffer,
  call: ProviderCall,
  io?: HttpsIo,
): Promise<ProviderResult> {
  const budget = createBudget(io?.clock ?? systemEmailClock, call.timeoutMs, call.signal);
  try {
    const exchange = await postHttps(
      {
        hostname: HOST,
        path: PATH,
        body,
        headers: {
          Host: HOST,
          Authorization: `Bearer ${apiKey}`,
          'Content-Type': 'application/json',
          'Content-Length': String(body.length),
          'Accept-Encoding': 'identity',
          Connection: 'close',
        },
      },
      budget,
      io,
    );
    return 'failure' in exchange ? exchange.failure : sendGridResult(exchange.reply, mode, apiKey);
  } finally {
    budget.close();
  }
}
