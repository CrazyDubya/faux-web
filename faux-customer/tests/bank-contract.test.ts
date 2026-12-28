// The client against the real bank, which has to be installed: `npm ci` in ../faux-bank.
import { beforeEach, expect, it, vi } from 'vitest';

vi.mock('cloudflare:workers', () => ({ DurableObject: class {} }));

import bank from '../../faux-bank/src/index';
import { createTestDb } from '../../faux-bank/src/__tests__/helpers/bank';
import { createMoney, FauxBankAPIError, FauxBankClient } from '../src/clients/fauxbank.js';

let client: FauxBankClient;
let owner: string;

beforeEach(async () => {
  vi.spyOn(console, 'log').mockImplementation(() => {});
  const env = { DB: createTestDb(), ENVIRONMENT: 'development' };
  vi.stubGlobal('fetch', (url: string, init: RequestInit) =>
    bank.fetch(new Request(url, init) as never, env as never, undefined as never)
  );
  owner = 'CUST-SIM';
  await env.DB
    .prepare(`INSERT INTO customers (id, type, name, cip_status) VALUES (?, 'INDIVIDUAL', 'Sim', 'VERIFIED')`)
    .bind(owner)
    .run();
  client = new FauxBankClient({
    baseUrl: 'http://bank.test',
    agentId: 'sim',
    agentType: 'ADMIN',
    capabilities: ['ACCOUNT_READ', 'ACCOUNT_WRITE', 'BALANCE_READ', 'TRANSACTION_READ', 'PAYMENT_INITIATE', 'MERCHANT_PROCESSING'],
  });
});

it('opens accounts, moves money and reads it back', async () => {
  const from = await client.createAccount({ type: 'CH', segment: 'RETL', ownerId: owner, name: 'Main', initialDeposit: createMoney(500) });
  const to = await client.createAccount({ type: 'SV', segment: 'RETL', ownerId: owner, name: 'Rainy day' });
  const move = { fromAccount: from.id, toAccount: to.id, amount: createMoney(120), memo: 'Save', idempotencyKey: 'once' };
  expect((await client.transfer(move)).status).toBe('POSTED');
  await expect(client.transfer(move)).rejects.toMatchObject({ code: 'FB-3003' });

  expect((await client.getBalance(from.id)).available.value).toBe(38_000);
  expect((await client.getAccount(to.id)).balances.ledger.value).toBe(12_000);
  const page = await client.getTransactionHistory(from.id, { limit: 1 });
  expect(page.transactions).toHaveLength(1);
  const rest = await client.getTransactionHistory(from.id, { cursor: page.next_cursor! });
  expect(rest.transactions).toHaveLength(1);
});

it('authorizes, captures, voids and reports a declined card', async () => {
  const customer = await client.createAccount({ type: 'CH', segment: 'RETL', ownerId: owner, name: 'C', initialDeposit: createMoney(500) });
  const shop = await client.createAccount({ type: 'MC', segment: 'COMM', ownerId: owner, name: 'S' });
  const authorize = (dollars: number) =>
    client.authorizeCard({ merchantAccount: shop.id, cardToken: client.getCardToken(customer.id), amount: createMoney(dollars), orderReference: 'o' });

  const { authorization_id } = await authorize(80);
  expect((await client.captureAuthorization(authorization_id, createMoney(50))).amount_captured.value).toBe(5_000);
  await client.voidAuthorization(authorization_id);
  expect((await client.getBalance(customer.id)).held.value).toBe(0);
  expect(await authorize(5_000)).toMatchObject({ status: 'DECLINED', decline_reason: 'INSUFFICIENT_FUNDS' });
});

it('drives the testing endpoints and surfaces errors with their code', async () => {
  await client.injectFailure({ network: 'FAUXVISA', failureType: 'TIMEOUT', probability: 0.5, durationSeconds: 60 });
  await client.advanceTime('P1D');
  await expect(client.getAccount('CH-RETL-NOSUCHAC-XX')).rejects.toBeInstanceOf(FauxBankAPIError);
  await client.resetEnvironment({ seedScenario: 'RETAIL_DEMO' });
});
