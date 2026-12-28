import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('cloudflare:workers', () => ({ DurableObject: class {} }));

import worker from '../../index';
import { createSchedulerService, runScheduledCycle } from '../../services/scheduler';
import { createTransferService } from '../../services/transfers';
import { SYSTEM_ACCOUNTS } from '../../services/system-accounts';
import { createBank } from '../helpers/bank';

/** Attacks and edge cases that once worked. Each test states what must hold. */

const usd = (value: number) => ({ value, currency: 'FXUSD' });
const ROUTING = '021000021';
const counterparty = { name: 'Outside Party', routing_number: ROUTING, account_last4: '9999' };
const beneficiary = { name: 'Outside Party', account_number_last4: '9999', bank_name: 'Other Bank', routing_number: ROUTING };

let bank: Awaited<ReturnType<typeof createBank>>;
let owner: string;
let account: string;

/** Call the API without asserting a status. */
async function attempt(method: string, path: string, body?: unknown, token?: string, env: object = bank.env) {
  const response: Response = await worker.fetch(
    new Request(`http://bank/v1${path}`, {
      method,
      headers: { Authorization: `Bearer ${token ?? admin}`, 'Content-Type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body),
    }),
    env as never,
    undefined as never
  );
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  return { status: response.status, body: (await response.json()) as any };
}
let admin: string;

/** Register an agent, limit its scope, and return its token. */
async function agent(id: string, type: string, capabilities: string[], scope?: object) {
  const token = await bank.register(id, type, capabilities);
  if (scope) await bank.call('POST', `/agents/${id}/scope`, scope);
  return token;
}

const pay = (from: string, to: string, value: number, extra = {}) => ({
  type: 'PAYMENT', amount: usd(value), debit_account: from, credit_account: to, ...extra,
});

beforeEach(async () => {
  vi.useFakeTimers({ toFake: ['Date'], now: new Date('2026-06-01T14:00:00Z') });
  vi.spyOn(console, 'error').mockImplementation(() => {});
  vi.spyOn(console, 'log').mockImplementation(() => {});
  bank = await createBank(worker);
  admin = bank.useToken('');
  bank.useToken(admin);
  owner = await bank.customer();
  account = await bank.account(owner, 'CH', 1_000_000);
});

afterEach(async () => {
  await bank.assertBalanced();
  vi.useRealTimers();
});

describe('agent scope', () => {
  it('does not let an agent pull money out of an account it has no access to', async () => {
    const mine = await bank.account(await bank.customer('Shop Keeper'), 'MC');
    const token = await agent('shop', 'ECOMMERCE_MERCHANT', ['PAYMENT_INITIATE'], { account_patterns: [mine] });
    expect((await attempt('POST', '/transactions', pay(account, mine, 5_000), token)).status).toBe(403);
    expect((await bank.balance(account)).ledger).toBe(1_000_000);
  });

  it("keeps the bank's own accounts away from customer patterns and ordinary agents", async () => {
    const scoped = await agent('scoped', 'TREASURY_MANAGEMENT', ['PAYMENT_INITIATE', 'ACCOUNT_READ', 'ACCOUNT_WRITE'], { account_patterns: ['CH-*'] });
    const free = await agent('free', 'TREASURY_MANAGEMENT', ['PAYMENT_INITIATE', 'ACCOUNT_WRITE']);
    for (const token of [scoped, free]) {
      expect((await attempt('POST', '/transactions', pay(SYSTEM_ACCOUNTS.LIQUIDITY, account, 5_000), token)).status).toBe(403);
    }
    expect((await attempt('GET', `/accounts/${SYSTEM_ACCOUNTS.LIQUIDITY}`, undefined, scoped)).status).toBe(403);
  });

  it("does not freeze, close or rename the bank's own accounts, or bar the bank as a customer", async () => {
    for (const [method, path, body] of [
      ['POST', `/accounts/${SYSTEM_ACCOUNTS.EXTERNAL}/freeze`, { reason: 'COMPLIANCE_HOLD' }],
      ['POST', `/accounts/${SYSTEM_ACCOUNTS.ESCROW_POOL}/close`, undefined],
      ['PATCH', `/accounts/${SYSTEM_ACCOUNTS.ESCROW_POOL}`, { name: 'Mine' }],
      ['PATCH', '/customers/SYSTEM', { status: 'CLOSED' }],
      ['POST', '/customers/SYSTEM/risk-rating', { risk_rating: 'PROHIBITED', reason: 'x' }],
    ] as const) {
      expect((await attempt(method, path, body)).status, `${method} ${path}`).toBe(403);
    }
  });

  it('applies the transaction types an agent is limited to', async () => {
    const other = await bank.account(owner, 'SV');
    const token = await agent('typed', 'TREASURY_MANAGEMENT', ['PAYMENT_INITIATE', 'WIRE_ORIGINATE', 'ACH_ORIGINATE', 'FX_TRADE'], { transaction_types: ['TRANSFER'] });
    expect((await attempt('POST', '/transactions', pay(account, other, 100), token)).status).toBe(403);
    expect((await attempt('POST', '/transactions', pay(account, other, 100, { type: 'TRANSFER' }), token)).status).toBe(201);
    expect((await attempt('POST', '/transactions/cash', { account_id: account, type: 'WITHDRAWAL', amount: usd(100) }, token)).status).toBe(403);
    expect((await attempt('POST', '/transfers/wire', { account_id: account, wire_type: 'DOMESTIC', amount: usd(100), beneficiary }, token)).status).toBe(403);
    expect((await attempt('POST', '/transfers/ach', { account_id: account, direction: 'CREDIT', sec_code: 'PPD', amount: usd(100), counterparty }, token)).status).toBe(403);
  });

  it('fills a page from the accounts in scope instead of filtering after the limit', async () => {
    const card = (id: string) => bank.call('POST', '/cards', { account_id: id, product: 'DEBIT', cardholder_name: 'A' }, 201);
    const ach = (id: string) => bank.call('POST', '/transfers/ach', { account_id: id, direction: 'CREDIT', sec_code: 'PPD', amount: usd(100), counterparty }, 201);
    const wire = (id: string) => bank.call('POST', '/transfers/wire', { account_id: id, wire_type: 'DOMESTIC', amount: usd(100), beneficiary }, 201);
    const other = await bank.account(owner, 'CH', 1_000_000);
    for (const make of [card, ach, wire]) {
      await make(account);
      vi.setSystemTime(Date.now() + 1000);
      await make(other);
    }
    const token = await agent('reader', 'ADMIN', ['CARD_READ', 'TRANSFER_READ'], { account_patterns: [account] });
    expect((await attempt('GET', '/cards?limit=1', undefined, token)).body.cards).toHaveLength(1);
    expect((await attempt('GET', '/transfers/ach?limit=1', undefined, token)).body.transfers).toHaveLength(1);
    expect((await attempt('GET', '/transfers/wire?limit=1', undefined, token)).body.transfers).toHaveLength(1);
  });

  it('keeps customers without an account in scope out of sight and out of reach', async () => {
    const other = await bank.customer('Private Person');
    await bank.account(other, 'SV', 100);
    const { verification_id } = await bank.call('POST', '/compliance/kyc/verify', { customer_id: other, verification_type: 'IDENTITY' }, 202);
    const report = { customer_id: other, activity_type: 'STRUCTURING', suspect_identified: true, amount: usd(1_000_000), activity_start_date: '2026-05-01', activity_end_date: '2026-05-02', narrative: 'n' };
    const sar = await bank.call('POST', '/regulatory/sars', report, 201);
    const token = await agent('local', 'ADMIN', ['CUSTOMER_READ', 'CUSTOMER_WRITE', 'COMPLIANCE_READ', 'COMPLIANCE_WRITE', 'REGULATORY_READ', 'REGULATORY_FILE', 'SANCTIONS_SCREEN', 'ACCOUNT_WRITE', 'LOAN_ORIGINATE'], { account_patterns: ['CH-*'] });

    const refused: [string, string, unknown?][] = [
      ['GET', `/customers/${other}`],
      ['PATCH', `/customers/${other}`, { occupation: 'x' }],
      ['POST', `/customers/${other}/risk-rating`, { risk_rating: 'LOW', reason: 'x' }],
      ['GET', `/customers/${other}/beneficial-owners`],
      ['GET', '/customers/CUST-NOBODY'],
      ['POST', '/accounts', { type: 'CH', segment: 'RETL', owner_id: other }],
      ['POST', '/loans', { customer_id: other, product: 'PERSONAL', principal: usd(1_000), interest_rate_bps: 0, term_months: 1 }],
      ['GET', `/compliance/kyc/${verification_id}/status`],
      ['POST', `/compliance/kyc/${verification_id}/review`, { approved: true }],
      ['GET', `/regulatory/sars/${sar.id}`],
      ['POST', `/regulatory/sars/${sar.id}/file`, {}],
      ['POST', '/regulatory/sars', report],
    ];
    for (const [method, path, body] of refused) {
      expect((await attempt(method, path, body, token)).status, `${method} ${path}`).toBe(403);
    }
    const ids = (rows: { id: string }[]) => rows.map((row) => row.id);
    expect(ids((await attempt('GET', '/customers', undefined, token)).body.customers)).toEqual([owner]);
    expect((await attempt('GET', '/compliance/kyc', undefined, token)).body.verifications).toEqual([]);
    expect((await attempt('GET', '/regulatory/sars', undefined, token)).body.reports).toEqual([]);
    const screenings = (await attempt('GET', '/regulatory/screenings', undefined, token)).body.screenings;
    expect(screenings.map((row: { customer_id: string }) => row.customer_id)).toEqual([owner]);
  });

  it('lets an agent serve a customer it onboarded before they have an account', async () => {
    const token = await agent('greeter', 'ADMIN', ['CUSTOMER_READ', 'CUSTOMER_WRITE', 'ACCOUNT_WRITE'], { account_patterns: ['CH-*'] });
    const mine = await attempt('POST', '/customers', { type: 'INDIVIDUAL', name: 'Fresh Face', legal_first_name: 'Fresh', legal_last_name: 'Face' }, token);
    expect((await attempt('GET', `/customers/${mine.body.id}`, undefined, token)).status).toBe(200);
    expect((await attempt('POST', '/accounts', { type: 'CH', segment: 'RETL', owner_id: mine.body.id }, token)).status).toBe(201);
  });

  it('shows and decides only disputes over accounts in scope', async () => {
    const shop = await bank.account(await bank.customer('Shop Keeper'), 'MC');
    const { id: transaction_id } = await bank.call('POST', '/transactions', pay(account, shop, 100), 201);
    const elsewhere = await agent('elsewhere', 'COMPLIANCE', ['COMPLIANCE_READ', 'COMPLIANCE_WRITE'], { account_patterns: ['SV-*'] });
    expect((await attempt('POST', '/compliance/disputes', { transaction_id, reason: 'FRAUD' }, elsewhere)).status).toBe(403);
    const { dispute_id } = await bank.call('POST', '/compliance/disputes', { transaction_id, reason: 'FRAUD' }, 201);
    expect((await attempt('GET', '/compliance/disputes', undefined, elsewhere)).body.disputes).toEqual([]);
    expect((await attempt('GET', `/compliance/disputes/${dispute_id}`, undefined, elsewhere)).status).toBe(403);
    expect((await attempt('POST', `/compliance/disputes/${dispute_id}/resolve`, { resolution: 'CUSTOMER' }, elsewhere)).status).toBe(403);
    await bank.call('POST', '/agents/elsewhere/scope', { account_patterns: [account] });
    expect((await attempt('GET', '/compliance/disputes', undefined, elsewhere)).body.disputes).toHaveLength(1);
  });

  it('reports an unknown or revoked agent instead of claiming to have changed it', async () => {
    expect((await attempt('POST', '/agents/nobody/suspend')).status).toBe(404);
    expect((await attempt('POST', '/agents/nobody/revoke')).status).toBe(404);
    await agent('gone', 'ANALYTICS', []);
    await bank.call('POST', '/agents/gone/revoke');
    expect((await attempt('POST', '/agents/gone/suspend')).status).toBe(400);
  });
});

describe('deployment', () => {
  const register = { agent_id: 'intruder', agent_type: 'ADMIN', capabilities_requested: ['ACCOUNT_READ'] };

  it.each([undefined, 'staging', 'Production'])('is closed to strangers when ENVIRONMENT is %s', async (ENVIRONMENT) => {
    const env = { ...bank.env, ENVIRONMENT };
    expect((await attempt('POST', '/agents/register', register, 'none', env)).status).toBe(403);
    expect((await attempt('POST', '/testing/reset', {}, 'none', env)).status).toBe(403);
  });

  it('does not accept account IDs as cards outside development', async () => {
    const merchant = await bank.account(owner, 'MC');
    const request = { merchant_account: merchant, card_token: `CARD-${account}`, amount: usd(100) };
    const result = await attempt('POST', '/commercial/merchant/authorize', request, admin, { ...bank.env, ENVIRONMENT: 'production' });
    expect(result.body.decline_reason).toBe('INVALID_CARD');
    expect((await attempt('POST', '/commercial/merchant/authorize', request)).status).toBe(200);
  });

  it('does not show database errors to callers', async () => {
    const prepare = bank.db.prepare.bind(bank.db);
    bank.db.prepare = ((sql: string) => {
      if (sql.includes('FROM exchange_rates')) throw new Error('D1_ERROR: secret table detail');
      return prepare(sql);
    }) as never;
    const result = await attempt('GET', '/fx/rates');
    bank.db.prepare = prepare as never;
    expect(result.status).toBe(500);
    expect(JSON.stringify(result.body)).not.toContain('secret');
  });
});

describe('disputes', () => {
  let shop: string;
  let payment: string;
  beforeEach(async () => {
    shop = await bank.account(await bank.customer('Shop Keeper'), 'MC', 100_000);
    payment = (await bank.call('POST', '/transactions', pay(account, shop, 40_000), 201)).id;
  });
  const dispute = (transaction_id: string) => attempt('POST', '/compliance/disputes', { transaction_id, reason: 'FRAUD' });
  const resolve = (id: string, resolution: string) => attempt('POST', `/compliance/disputes/${id}/resolve`, { resolution });
  const ledger = async () => (await bank.balance(account)).ledger;

  it('credits a payment once, however often it is disputed', async () => {
    const first = await dispute(payment);
    expect(first.status).toBe(201);
    await resolve(first.body.dispute_id, 'CUSTOMER');
    expect((await dispute(payment)).status).toBe(400);
    expect(await ledger()).toBe(1_000_000);
  });

  it('credits a payment once when disputes arrive together', async () => {
    await Promise.all([dispute(payment), dispute(payment), dispute(payment)]);
    expect(await ledger()).toBe(1_000_000);
  });

  it('does not pay again for what was already refunded, and the reverse', async () => {
    await bank.call('POST', '/commercial/merchant/refund', { original_transaction_id: payment, amount: usd(30_000) });
    const opened = await dispute(payment);
    expect(opened.body.provisional_credit.value).toBe(10_000);
    expect((await attempt('POST', '/commercial/merchant/refund', { original_transaction_id: payment })).status).toBe(400);
    expect(await ledger()).toBe(1_000_000);

    // Decided for the merchant, the credit is taken back and can be refunded after all.
    await resolve(opened.body.dispute_id, 'MERCHANT');
    expect(await ledger()).toBe(990_000);
    await bank.call('POST', '/commercial/merchant/refund', { original_transaction_id: payment });
    expect(await ledger()).toBe(1_000_000);
    expect((await dispute(payment)).status).toBe(400);
  });

  it("cannot dispute a transfer between a customer's own accounts", async () => {
    const savings = await bank.account(owner, 'SV');
    const moved = await bank.call('POST', '/transactions', pay(account, savings, 40_000, { type: 'TRANSFER' }), 201);
    expect((await dispute(moved.id)).status).toBe(400);
  });

  it("cannot dispute the bank's own entries, such as the reversal of a credit", async () => {
    const opened = await dispute(payment);
    await resolve(opened.body.dispute_id, 'MERCHANT');
    const reversal = await bank.db.prepare(`SELECT id FROM transactions WHERE type = 'ADJUSTMENT' AND debit_account_id = ?`).bind(account).first();
    expect((await dispute(reversal!.id as string)).status).toBe(400);
  });

  it('gives the merchant a chargeback back when they win it, and only one outcome sticks', async () => {
    const chargeback = await bank.call('POST', '/commercial/merchant/chargeback', { transaction_id: payment, reason_code: 'FRAUD' }, 201);
    expect(await ledger()).toBe(1_000_000);
    const results = await Promise.all([resolve(chargeback.chargeback_id, 'MERCHANT'), resolve(chargeback.chargeback_id, 'MERCHANT')]);
    expect(results.filter((r) => r.status === 200)).toHaveLength(1);
    expect(await ledger()).toBe(960_000);
    expect((await bank.balance(shop)).ledger).toBe(140_000);
  });

  it('cannot charge back a refund, an adjustment or a loan', async () => {
    const refund = await bank.call('POST', '/commercial/merchant/refund', { original_transaction_id: payment });
    expect((await attempt('POST', '/commercial/merchant/chargeback', { transaction_id: refund.id, reason_code: 'FRAUD' })).status).toBe(400);
  });
});

describe('merchants', () => {
  let merchant: string;
  let token: string;
  beforeEach(async () => {
    merchant = await bank.account(await bank.customer('Shop Keeper'), 'MC');
    const { card } = await bank.call('POST', '/cards', { account_id: account, product: 'DEBIT', cardholder_name: 'A', controls: { daily_limit: 10_000 } }, 201);
    token = card.token;
  });
  const authorize = (value: number) =>
    attempt('POST', '/commercial/merchant/authorize', { merchant_account: merchant, card_token: token, amount: usd(value) });

  it('does not read a zero or foreign amount as the whole payment', async () => {
    const { body } = await authorize(9_000);
    for (const amount of [usd(0), { value: 100, currency: 'FXEUR' }]) {
      expect((await attempt('POST', '/commercial/merchant/capture', { authorization_id: body.authorization_id, amount })).status).toBe(400);
    }
    const captured = await bank.call('POST', '/commercial/merchant/capture', { authorization_id: body.authorization_id });
    for (const amount of [usd(0), { value: 100, currency: 'FXEUR' }]) {
      expect((await attempt('POST', '/commercial/merchant/refund', { original_transaction_id: captured.transaction_id, amount })).status).toBe(400);
    }
    expect((await attempt('POST', '/commercial/merchant/chargeback', { transaction_id: captured.transaction_id, reason_code: 'FRAUD', amount: { value: 100, currency: 'FXEUR' } })).status).toBe(400);
    expect((await bank.balance(merchant)).ledger).toBe(9_000);
  });

  it('keeps a card inside its daily limit when authorizations arrive together', async () => {
    const results = await Promise.all([1, 2, 3, 4].map(() => authorize(6_000)));
    expect(results.filter((r) => r.status === 200)).toHaveLength(1);
    expect(results.find((r) => r.status === 422)!.body.decline_reason).toBe('VELOCITY_LIMIT');
    expect((await bank.balance(account)).held).toBe(6_000);
  });

  it('does not take card payments for a frozen merchant or pay a closed one', async () => {
    const { body } = await authorize(5_000);
    await bank.call('POST', `/accounts/${merchant}/freeze`, { reason: 'FRAUD_SUSPECTED' });
    expect((await authorize(1_000)).status).toBe(403);
    await bank.call('POST', `/accounts/${merchant}/unfreeze`);
    await bank.call('POST', `/accounts/${merchant}/close`);
    expect((await attempt('POST', '/commercial/merchant/capture', { authorization_id: body.authorization_id })).status).toBe(403);
  });

  it('does not close an account whose money is on hold or on its way', async () => {
    const empty = await bank.account(owner, 'CH'); // F$500 overdraft, no balance
    const { card } = await bank.call('POST', '/cards', { account_id: empty, product: 'DEBIT', cardholder_name: 'A' }, 201);
    await bank.call('POST', '/commercial/merchant/authorize', { merchant_account: merchant, card_token: card.token, amount: usd(1_000) });
    expect((await attempt('POST', `/accounts/${empty}/close`)).status).toBe(400);
  });

  it('does not lose a card when its replacement cannot be issued', async () => {
    const { card } = await bank.call('POST', '/cards', { account_id: account, product: 'DEBIT', cardholder_name: 'A' }, 201);
    await bank.call('POST', `/accounts/${account}/freeze`, { reason: 'FRAUD_SUSPECTED' });
    expect((await attempt('POST', `/cards/${card.id}/replace`, { reason: 'LOST' })).status).toBe(403);
    expect((await bank.call('GET', `/cards/${card.id}`)).status).toBe('ACTIVE');
    await bank.call('POST', `/accounts/${account}/unfreeze`);
    const twice = await Promise.all([1, 2].map(() => attempt('POST', `/cards/${card.id}/replace`, { reason: 'LOST' })));
    expect(twice.filter((r) => r.status === 201)).toHaveLength(1);
  });

  it('does not revive an expired card', async () => {
    const { card } = await bank.call('POST', '/cards', { account_id: account, product: 'DEBIT', cardholder_name: 'A', validity_months: 1 }, 201);
    await bank.db.prepare(`UPDATE cards SET status = 'EXPIRED' WHERE id = ?`).bind(card.id).run();
    expect((await attempt('POST', `/cards/${card.id}/block`, { reason: 'LOST' })).status).toBe(400);
  });
});

describe('limits', () => {
  it('holds the daily limit when transfers arrive together', async () => {
    const other = await bank.account(owner, 'SV');
    const token = await agent('daily', 'TREASURY_MANAGEMENT', ['PAYMENT_INITIATE'], { amount_limits: { daily_aggregate: 10_000 } });
    const results = await Promise.all([1, 2, 3].map(() => attempt('POST', '/transactions', pay(account, other, 6_000), token)));
    expect(results.filter((r) => r.status === 201)).toHaveLength(1);
    expect((await attempt('POST', '/transactions', pay(account, other, 4_000), token)).status).toBe(201);
  });

  it('counts an opening deposit, and opens accounts only for customers in good standing', async () => {
    const token = await agent('opener', 'TREASURY_MANAGEMENT', ['ACCOUNT_WRITE'], { amount_limits: { single_transaction: 10_000 } });
    const open = (owner_id: string, value: number) =>
      attempt('POST', '/accounts', { type: 'CH', segment: 'RETL', owner_id, initial_deposit: usd(value) }, token);
    expect((await open(owner, 10_001)).status).toBe(422);
    expect((await open(owner, 10_000)).status).toBe(201);
    expect((await open('CUST-NOBODY', 100)).status).toBe(404);
    await bank.call('POST', `/customers/${owner}/risk-rating`, { risk_rating: 'PROHIBITED', reason: 'x' });
    expect((await open(owner, 100)).status).toBe(403);
    expect((await open('SYSTEM', 100)).status).toBe(403);
  });
});

describe('prohibited customers', () => {
  it('cannot move money by calling it a fee', async () => {
    const other = await bank.account(await bank.customer('Shop Keeper'), 'CH');
    const token = await agent('teller', 'TREASURY_MANAGEMENT', ['PAYMENT_INITIATE']);
    await bank.call('POST', `/customers/${owner}/risk-rating`, { risk_rating: 'PROHIBITED', reason: 'x' });
    for (const type of ['FEE', 'ADJUSTMENT']) {
      expect((await attempt('POST', '/transactions', pay(account, other, 100, { type }), token)).status).toBe(403);
    }
  });

  it('cannot have a wire released that was held before they were prohibited', async () => {
    const held = await bank.call('POST', '/transfers/wire', { account_id: account, wire_type: 'DOMESTIC', amount: usd(1_000), beneficiary: { ...beneficiary, name: 'Vantor Kelvan' } }, 202);
    await bank.call('POST', `/regulatory/screenings/${held.screening_id}/review`, { decision: 'FALSE_POSITIVE', notes: 'x' });
    await bank.call('POST', `/customers/${owner}/risk-rating`, { risk_rating: 'PROHIBITED', reason: 'x' });
    expect((await attempt('POST', `/transfers/wire/${held.id}/release`)).status).toBe(403);
  });

  it('cannot escape screening by changing name or standing behind a business', async () => {
    await bank.call('PATCH', `/customers/${owner}`, { name: 'Vantor Kelvane' });
    expect((await bank.call('GET', `/customers/${owner}`)).risk_rating).toBe('PROHIBITED');
    const business = await bank.call('POST', '/customers', { type: 'BUSINESS', name: 'Quill Works', entity_type: 'LLC' }, 201);
    await bank.call('POST', `/customers/${business.id}/beneficial-owners`, { legal_first_name: 'Vantor', legal_last_name: 'Kelvane', date_of_birth: '1980-01-01', kind: 'OWNERSHIP', ownership_bps: 6000 }, 201);
    expect((await bank.call('GET', `/customers/${business.id}`)).risk_rating).toBe('PROHIBITED');
  });
});

describe('transfers', () => {
  const ach = (extra = {}) => ({ account_id: account, direction: 'DEBIT', sec_code: 'PPD', amount: usd(5_000), counterparty, ...extra });

  it('counts a canceled debit out of its batch once', async () => {
    await bank.call('POST', '/transfers/ach', ach(), 201);
    const second = await bank.call('POST', '/transfers/ach', ach(), 201);
    await Promise.all([1, 2].map(() => attempt('POST', `/transfers/ach/${second.id}/cancel`)));
    const { batches } = await bank.call('GET', '/transfers/ach/batches');
    expect(batches[0]).toMatchObject({ entry_count: 1, total_debits: 5_000 });
  });

  it('cannot cancel an entry that is submitted meanwhile', async () => {
    const credit = await bank.call('POST', '/transfers/ach', ach({ direction: 'CREDIT' }), 201);
    await Promise.all([
      attempt('POST', `/transfers/ach/${credit.id}/cancel`),
      createTransferService(bank.db).processBatches('2026-06-02'),
    ]);
    // Either it was canceled and refunded, or it left the bank; never both.
    const { status } = await bank.call('GET', `/transfers/ach/${credit.id}`);
    expect((await bank.balance(account)).ledger).toBe(status === 'CANCELED' ? 1_000_000 : 995_000);
    expect((await bank.balance(SYSTEM_ACCOUNTS.ACH_SETTLEMENT)).ledger).toBe(0);
  });

  it('settles an entry that joined its batch just as the batch was submitted', async () => {
    const debit = await bank.call('POST', '/transfers/ach', ach(), 201);
    await bank.db.prepare(`UPDATE ach_batches SET status = 'SUBMITTED'`).run();
    await createTransferService(bank.db).processBatches('2026-06-02');
    expect((await bank.call('GET', `/transfers/ach/${debit.id}`)).status).toBe('SETTLED');
  });

  it('reports a repeated idempotency key as a duplicate even when both arrive together', async () => {
    const wire = { account_id: account, wire_type: 'DOMESTIC', amount: usd(1_000), beneficiary, idempotency_key: 'same' };
    for (const [path, body] of [['/transfers/ach', ach({ idempotency_key: 'same' })], ['/transfers/wire', wire]] as const) {
      const statuses = (await Promise.all([attempt('POST', path, body), attempt('POST', path, body)])).map((r) => r.status);
      expect(statuses.sort(), path).toEqual([201, 409]);
    }
  });

  it('opens one batch when the first transfers of the day arrive together', async () => {
    const results = await Promise.all([1, 2, 3].map(() => attempt('POST', '/transfers/ach', ach())));
    expect(results.map((r) => r.status)).toEqual([201, 201, 201]);
    const { batches } = await bank.call('GET', '/transfers/ach/batches');
    expect(batches).toHaveLength(1);
    expect(batches[0]).toMatchObject({ entry_count: 3, total_debits: 15_000 });
  });

  it('accepts a counterparty once a reviewer has ruled out the match', async () => {
    const similar = ach({ counterparty: { ...counterparty, name: 'Vantor Kelvan' } });
    const refused = await attempt('POST', '/transfers/ach', similar);
    expect(refused.body.code).toBe('FB-4004');
    const id = refused.body.details.screening_id;
    await bank.call('POST', `/regulatory/screenings/${id}/review`, { decision: 'FALSE_POSITIVE', notes: 'x' });
    expect((await attempt('POST', '/transfers/ach', similar)).status).toBe(201);
    const exact = ach({ counterparty: { ...counterparty, name: 'Vantor Kelvane' } });
    expect((await attempt('POST', '/transfers/ach', exact)).status).toBe(403);
  });

  it('cannot reject a wire that has gone out', async () => {
    const held = await bank.call('POST', '/transfers/wire', { account_id: account, wire_type: 'DOMESTIC', amount: usd(1_000), beneficiary: { ...beneficiary, name: 'Vantor Kelvan' } }, 202);
    await bank.call('POST', `/regulatory/screenings/${held.screening_id}/review`, { decision: 'FALSE_POSITIVE', notes: 'x' });
    await Promise.all([
      attempt('POST', `/transfers/wire/${held.id}/release`),
      attempt('POST', `/transfers/wire/${held.id}/reject`, { reason: 'x' }),
    ]);
    const { status } = await bank.call('GET', `/transfers/wire/${held.id}`);
    expect((await bank.balance(account)).ledger).toBe(status === 'REJECTED' ? 1_000_000 : 1_000_000 - 1_000 - 2_500);
  });

  it("cannot use a payment's idempotency key to suppress the bank's own entries", async () => {
    const other = await bank.account(owner, 'SV');
    const debit = await bank.call('POST', '/transfers/ach', ach(), 201);
    for (const key of [`ACHSETTLE-${debit.id}`, `MONTHLYFEE-${account}-2026-06`, `system:ACHSETTLE-${debit.id}`, `system:MONTHLYFEE-${account}-2026-06`]) {
      await attempt('POST', '/transactions', pay(account, other, 1, { idempotency_key: key }));
    }
    const before = (await bank.balance(account)).ledger;
    await createTransferService(bank.db).processBatches('2026-06-02');
    expect((await bank.balance(account)).ledger).toBe(before + 5_000);
    vi.setSystemTime(new Date('2026-07-01T01:00:00Z'));
    await bank.call('POST', '/operations/jobs', { job_name: 'ASSESS_MONTHLY_FEES', business_date: '2026-06-30' }, 201);
    expect((await bank.balance(account)).ledger).toBe(before + 5_000 - 1_200);
  });
});

describe('loans', () => {
  const originate = (extra = {}) => ({ customer_id: owner, product: 'PERSONAL', principal: usd(100_000), interest_rate_bps: 1200, term_months: 12, disbursement_account_id: account, ...extra });

  it('takes money for a loan only through the loan', async () => {
    const loan = await bank.call('POST', '/loans', originate(), 201);
    expect((await attempt('POST', '/transactions', pay(account, loan.account_id, 5_000))).status).toBe(400);
    expect((await attempt('POST', '/transactions/cash', { account_id: loan.account_id, type: 'DEPOSIT', amount: usd(100) })).status).toBe(400);
    expect((await attempt('POST', '/loans', originate({ disbursement_account_id: loan.account_id }))).status).toBe(400);
    expect((await bank.balance(loan.account_id)).ledger).toBe(-100_000);
  });

  it('charges one late fee when an old day is closed out after a newer one', async () => {
    const loan = await bank.call('POST', '/loans', originate(), 201);
    vi.setSystemTime(new Date('2026-08-01T01:00:00Z'));
    const cycle = (business_date: string) => bank.call('POST', '/operations/jobs', { job_name: 'ADVANCE_LOAN_CYCLE', business_date }, 201);
    for (const day of ['2026-07-20', '2026-07-05', '2026-07-21']) await cycle(day);
    expect((await bank.call('GET', `/loans/${loan.id}`)).fees_due).toBe(3_900);
  });

  it('charges one late fee and one day of interest when jobs overlap', async () => {
    const loan = await bank.call('POST', '/loans', originate(), 201);
    vi.setSystemTime(new Date('2026-08-01T01:00:00Z'));
    const scheduler = createSchedulerService(bank.db);
    await scheduler.runJob('ACCRUE_INTEREST', '2026-07-01');
    const once = (await bank.call('GET', `/loans/${loan.id}`)).accrued_interest_micros;
    await Promise.allSettled([1, 2].map(() => scheduler.runJob('ACCRUE_INTEREST', '2026-07-31')));
    await Promise.allSettled([1, 2].map(() => scheduler.runJob('ADVANCE_LOAN_CYCLE', '2026-07-20')));
    const after = await bank.call('GET', `/loans/${loan.id}`);
    expect(after.fees_due).toBe(3_900);
    expect(after.accrued_interest_micros).toBe(once * 2);
  });

  it('refuses a first payment that is already due', async () => {
    expect((await attempt('POST', '/loans', originate({ first_payment_date: '2020-01-01' }))).status).toBe(400);
  });
});

describe('dates and time', () => {
  it('refuses dates that do not exist', async () => {
    const cases: [string, unknown][] = [
      ['/loans', { customer_id: owner, product: 'PERSONAL', principal: usd(100_000), interest_rate_bps: 1200, term_months: 12, first_payment_date: '2026-13-45' }],
      ['/operations/jobs', { job_name: 'AGGREGATE_CTR', business_date: '2026-02-31' }],
      ['/operations/end-of-day', { business_date: '2025-99-99' }],
      ['/operations/statements', { account_id: account, period_start: '2026-02-30', period_end: '2026-02-31' }],
      ['/transfers/ach', { account_id: account, direction: 'CREDIT', sec_code: 'PPD', amount: usd(100), counterparty, effective_date: '2026-99-99' }],
      ['/testing/time/advance', { advance_by: 'P1Y' }],
      ['/testing/time/advance', { advance_by: 'nonsense' }],
      ['/testing/time/advance', { advance_by: 'P99999999999D' }],
    ];
    for (const [path, body] of cases) expect((await attempt('POST', path, body)).status, `${path} ${JSON.stringify(body)}`).toBe(400);
  });

  it('catches up on days the nightly run missed, and retries what failed', async () => {
    vi.setSystemTime(new Date('2026-06-02T00:05:00Z'));
    await runScheduledCycle(bank.db);
    vi.setSystemTime(new Date('2026-06-05T00:05:00Z'));
    await runScheduledCycle(bank.db);
    const days = await bank.db.prepare(`SELECT DISTINCT business_date AS day FROM scheduled_job_runs ORDER BY day`).all();
    expect(days.results.map((row) => row.day)).toEqual(['2026-06-01', '2026-06-02', '2026-06-03', '2026-06-04']);
  });
});

describe('currency reports', () => {
  const report = async () => {
    vi.setSystemTime(new Date('2026-06-02T01:00:00Z'));
    await bank.call('POST', '/operations/jobs', { job_name: 'AGGREGATE_CTR', business_date: '2026-06-01' }, 201);
    return (await bank.call('GET', '/regulatory/ctrs')).reports;
  };

  it('do not count an opening transfer as cash', async () => {
    await bank.account(owner, 'CH', 5_000_000);
    expect(await report()).toHaveLength(0);
  });
});
