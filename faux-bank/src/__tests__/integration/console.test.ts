import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('cloudflare:workers', () => ({ DurableObject: class {} }));

import worker from '../../index';
import { createLedgerService } from '../../services/ledger';
import { createLoanService } from '../../services/loans';
import { createMerchantService } from '../../services/merchant';
import { createBank } from '../helpers/bank';

const usd = (value: number) => ({ value, currency: 'FXUSD' as const });

let bank: Awaited<ReturnType<typeof createBank>>;

beforeEach(async () => {
  vi.useFakeTimers({ toFake: ['Date'], now: new Date('2026-06-01T14:00:00Z') });
  vi.spyOn(console, 'error').mockImplementation(() => {});
  bank = await createBank(worker);
});

afterEach(async () => {
  await bank.assertBalanced();
  vi.useRealTimers();
});

async function shop() {
  const owner = await bank.customer();
  const account = await bank.account(owner, 'CH', 100_000);
  const merchant = await bank.account(owner, 'MC', 100_000);
  const authorize = async (value: number) =>
    (await bank.call('POST', '/commercial/merchant/authorize', { merchant_account: merchant, card_token: `CARD-${account}`, amount: usd(value) }))
      .authorization_id as string;
  const sell = async (value: number) =>
    (await bank.call('POST', '/commercial/merchant/capture', { authorization_id: await authorize(value) })).transaction_id as string;
  return { owner, account, merchant, authorize, sell };
}

const settled = async (work: Promise<unknown>[]) =>
  (await Promise.allSettled(work)).filter((result) => result.status === 'fulfilled').length;

describe('refunds', () => {
  it('cannot return more than was paid, across refunds and chargebacks', async () => {
    const { account, sell } = await shop();
    const sale = await sell(10_000);
    const refund = (value: number, status = 200) =>
      bank.call('POST', '/commercial/merchant/refund', { original_transaction_id: sale, amount: usd(value) }, status);
    await refund(6_000);
    await refund(5_000, 400);
    await refund(1_000);
    await bank.call('POST', '/commercial/merchant/chargeback', { transaction_id: sale, reason_code: 'FRAUD' }, 400);
    await bank.call('POST', '/commercial/merchant/chargeback', { transaction_id: sale, reason_code: 'FRAUD', amount: usd(3_000) }, 201);
    await refund(1, 400);
    expect((await bank.balance(account)).ledger).toBe(100_000);
  });

  it('holds the limit when refunds arrive together', async () => {
    const { account, sell } = await shop();
    const sale = await sell(10_000);
    const service = createMerchantService(bank.db, { testCards: true });
    const request = { original_transaction_id: sale, amount: usd(6_000) };
    expect(await settled([service.refund(request), service.refund(request)])).toBe(1);
    expect((await bank.balance(account)).ledger).toBe(96_000);
  });
});

describe('simultaneous requests', () => {
  it('cannot overdraw an account', async () => {
    const owner = await bank.customer();
    const from = await bank.account(owner, 'SV', 10_000);
    const to = await bank.account(owner, 'SV');
    const ledger = createLedgerService(bank.db);
    const move = () => ledger.postTransaction({ type: 'TRANSFER', amount: usd(7_000), debit_account: from, credit_account: to });
    const results = await Promise.allSettled([move(), move()]);
    expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
    expect(results.find((r) => r.status === 'rejected')).toMatchObject({ reason: { code: 'FB-3001' } });
    expect((await bank.balance(from)).ledger).toBe(3_000);
  });

  it('cannot reuse an idempotency key', async () => {
    const owner = await bank.customer();
    const from = await bank.account(owner, 'SV', 10_000);
    const to = await bank.account(owner, 'SV');
    const ledger = createLedgerService(bank.db);
    const move = () => ledger.postTransaction({ type: 'TRANSFER', amount: usd(1_000), debit_account: from, credit_account: to, idempotency_key: 'k' });
    const results = await Promise.allSettled([move(), move()]);
    expect(results.find((r) => r.status === 'rejected')).toMatchObject({ reason: { code: 'FB-3003' } });
  });

  it('cannot hold, capture or release the same money twice', async () => {
    const { account, merchant, authorize } = await shop();
    const service = createMerchantService(bank.db, { testCards: true });
    // F$1,000 plus a F$500 overdraft covers one of these, not both
    const hold = () => service.authorize({ merchant_account: merchant, card_token: `CARD-${account}`, amount: usd(90_000), capture_mode: 'MANUAL' });
    const holds = await Promise.all([hold(), hold()]);
    expect(holds.map((h) => h.status).sort()).toEqual(['APPROVED', 'DECLINED']);
    const held = holds.find((h) => h.status === 'APPROVED')!.authorization_id;
    expect(await settled([service.void(held), service.void(held)])).toBe(1);
    expect(await bank.balance(account)).toEqual({ ledger: 100_000, available: 100_000, held: 0 });

    const id = await authorize(10_000);
    expect(await settled([service.capture({ authorization_id: id }), service.capture({ authorization_id: id })])).toBe(1);
    expect(await bank.balance(account)).toEqual({ ledger: 90_000, available: 90_000, held: 0 });
  });

  it('cannot apply two loan payments to the same balance', async () => {
    const customer = await bank.customer();
    const account = await bank.account(customer, 'SV', 500_000);
    const loan = await bank.call('POST', '/loans', { customer_id: customer, product: 'PERSONAL', principal: usd(100_000), interest_rate_bps: 1200, term_months: 12 }, 201);
    const service = createLoanService(bank.db);
    const pay = () => service.makePayment(loan.id, { amount: usd(60_000), from_account_id: account, principal_only: true });
    expect(await settled([pay(), pay()])).toBe(1);
    expect((await bank.balance(account)).ledger).toBe(440_000);
    expect((await bank.call('GET', `/loans/${loan.id}`)).current_principal).toBe(40_000);
  });
});

describe('request rate limit', () => {
  it('refuses an agent over its limit until the next minute, without affecting others', async () => {
    const { token } = await bank.call('POST', '/agents/register', { agent_id: 'chatty', agent_type: 'ANALYTICS', capabilities_requested: ['ACCOUNT_READ'], rate_limits: { requests_per_minute: 3 } }, 201);
    const admin = bank.useToken(token);
    await bank.call('GET', '/accounts');
    await bank.call('GET', '/agents/me');
    await bank.call('GET', '/accounts');
    expect((await bank.call('GET', '/accounts', undefined, 429)).code).toBe('FB-5001');
    await bank.call('GET', '/agents/me', undefined, 429);
    bank.useToken(admin);
    await bank.call('GET', '/accounts');
    bank.useToken(token);
    vi.setSystemTime(new Date('2026-06-01T14:01:00Z'));
    await bank.call('GET', '/accounts');
  });
});

describe('console endpoints', () => {
  it('lists accounts and transactions with search, filters, totals and scope', async () => {
    const owner = await bank.customer('Avery Quill');
    const savings = await bank.account(owner, 'SV', 5_000);
    const checking = await bank.account(owner, 'CH', 7_000);
    await bank.account(await bank.customer('Someone Else'), 'SV');

    const all = await bank.call('GET', '/accounts');
    expect(all.total).toBe(3); // the bank's own accounts are left out
    expect((await bank.call('GET', '/accounts?q=quill')).total).toBe(2);
    const [found] = (await bank.call('GET', '/accounts?q=quill&type=SV')).accounts;
    expect(found).toMatchObject({ id: savings, owner_name: 'Avery Quill', balances: { ledger: { value: 5_000 } } });

    const first = await bank.call('GET', '/accounts?limit=2');
    const rest = await bank.call('GET', `/accounts?limit=2&cursor=${encodeURIComponent(first.next_cursor)}`);
    expect(new Set([...first.accounts, ...rest.accounts].map((a: { id: string }) => a.id)).size).toBe(3);

    const listed = await bank.call('GET', `/transactions?account_id=${checking}`);
    expect(listed).toMatchObject({ total: 1, transactions: [{ type: 'DEPOSIT', credit_account: checking }] });

    const token = await bank.register('scoped', 'CUSTOMER_SERVICE', ['ACCOUNT_READ', 'TRANSACTION_READ']);
    await bank.call('POST', '/agents/scoped/scope', { account_patterns: ['CH-*', 'sv-*', '[SV]*'] });
    bank.useToken(token);
    expect((await bank.call('GET', '/accounts')).accounts.map((a: { id: string }) => a.id)).toEqual([checking]);
    expect((await bank.call('GET', '/transactions')).total).toBe(1);
    expect((await bank.call('GET', '/operations/summary')).accounts.total).toBe(1);
    await bank.call('GET', '/agents', undefined, 403);
  });

  it('summarises the simulated day', async () => {
    const { sell, authorize } = await shop();
    await bank.advance(1);
    await sell(10_000);
    await authorize(2_000);
    const summary = await bank.call('GET', '/operations/summary');
    expect(summary).toMatchObject({
      accounts: { total: 2, active: 2 },
      today: { transactions: 1, volume: 10_000 },
      pending_authorizations: 1,
      open_disputes: 0,
      active_agents: 1,
    });
    expect(summary.hourly.find((h: { hour: number }) => h.hour === 14)).toEqual({ hour: 14, transactions: 1, volume: 10_000 });
  });

  it('suspends and reactivates agents, but never revives a revoked one', async () => {
    await bank.register('helper', 'ANALYTICS', ['ACCOUNT_READ']);
    await bank.call('POST', '/agents/helper/suspend');
    await bank.call('POST', '/agents/helper/reactivate');
    const { agents } = await bank.call('GET', '/agents');
    expect(agents.map((a: { id: string; status: string }) => [a.id, a.status]).sort()).toEqual([['admin', 'ACTIVE'], ['helper', 'ACTIVE']]);
    expect(JSON.stringify(agents)).not.toContain('token');
    await bank.call('POST', '/agents/helper/revoke');
    await bank.call('POST', '/agents/helper/reactivate', undefined, 400);
  });

  it('freezes and unfreezes an account', async () => {
    const account = await bank.account(await bank.customer(), 'SV');
    await bank.call('POST', `/accounts/${account}/freeze`, { reason: 'CUSTOMER_REQUEST' });
    await bank.call('POST', `/accounts/${account}/unfreeze`);
    expect((await bank.call('GET', `/accounts/${account}`)).status).toBe('ACTIVE');
  });

  it('reviews a KYC submission once', async () => {
    const customer_id = await bank.customer();
    const { verification_id } = await bank.call('POST', '/compliance/kyc/verify', { customer_id, verification_type: 'ADDRESS' }, 202);
    const { verifications } = await bank.call('GET', '/compliance/kyc?status=PENDING');
    expect(verifications).toMatchObject([{ id: verification_id, customer_name: 'Avery Quill' }]);
    await bank.call('POST', `/compliance/kyc/${verification_id}/review`, { approved: false, notes: 'Blurry' });
    await bank.call('POST', `/compliance/kyc/${verification_id}/review`, { approved: true }, 400);
    expect((await bank.call('GET', '/compliance/kyc')).verifications[0]).toMatchObject({ status: 'REJECTED', review_notes: 'Blurry', reviewed_by: 'admin' });
  });

  it('opens a dispute for the paying customer and settles it once', async () => {
    const { owner, account, sell } = await shop();
    const transaction_id = await sell(10_000);
    const { dispute_id } = await bank.call('POST', '/compliance/disputes', { transaction_id, reason: 'NOT_RECEIVED' }, 201);
    expect((await bank.balance(account)).ledger).toBe(100_000); // provisional credit
    const { disputes } = await bank.call('GET', '/compliance/disputes');
    expect(disputes).toMatchObject([{ id: dispute_id, customer_id: owner, account_id: account, amount: { value: 10_000 } }]);

    await bank.call('POST', `/compliance/disputes/${dispute_id}/resolve`, { resolution: 'MERCHANT', notes: 'Delivered' });
    await bank.call('POST', `/compliance/disputes/${dispute_id}/resolve`, { resolution: 'MERCHANT' }, 400);
    expect((await bank.balance(account)).ledger).toBe(90_000);
  });

  it('keeps an injected failure active in simulated time', async () => {
    const { merchant, account } = await shop();
    await bank.advance(5);
    await bank.call('POST', '/testing/network/inject-failure', { network: 'FAUXVISA', failure_type: 'DECLINED', probability: 1 });
    expect((await bank.call('GET', '/testing/network/failures')).failures).toHaveLength(1);
    await bank.call('POST', '/commercial/merchant/authorize', { merchant_account: merchant, card_token: `CARD-${account}`, amount: usd(100) }, 422);
    await bank.advance(1);
    expect((await bank.call('GET', '/testing/network/failures')).failures).toHaveLength(0);
  });

  it('names the field at fault in a bad request', async () => {
    const error = await bank.call('POST', '/transactions/cash', { account_id: 'nope', type: 'DEPOSIT', amount: { value: 'x' } }, 400);
    expect(error.code).toBe('FB-0001');
    expect(Object.keys(error.details.validation_errors)).toEqual(['account_id', 'amount.value']);
  });

  it('applies a changed fee to the next wire', async () => {
    const account = await bank.account(await bank.customer(), 'SV', 100_000);
    await bank.call('PATCH', '/operations/config', { wire_domestic_fee: 100 });
    await bank.call('PATCH', '/operations/config', { fed_funds_target: 1 }, 400);
    const { config } = await bank.call('GET', '/operations/config');
    expect(config.find((c: { key: string }) => c.key === 'wire_domestic_fee').value).toBe(100);
    await bank.call('POST', '/transfers/wire', { account_id: account, amount: usd(1_000), beneficiary: { name: 'Shop', bank_name: 'B', account_number_last4: '1111', routing_number: '021000021' } }, 201);
    expect((await bank.balance(account)).ledger).toBe(98_900);
  });

  it('keeps merchant agents to the accounts in their scope', async () => {
    const { merchant, account, sell, authorize } = await shop();
    const sale = await sell(1_000);
    const authorization_id = await authorize(1_000);
    const token = await bank.register('other-shop', 'ECOMMERCE_MERCHANT', ['MERCHANT_PROCESSING']);
    await bank.call('POST', '/agents/other-shop/scope', { account_patterns: ['MC-COMM-NOTTHISO-*'] });
    bank.useToken(token);
    await bank.call('POST', '/commercial/merchant/authorize', { merchant_account: merchant, card_token: `CARD-${account}`, amount: usd(1) }, 403);
    await bank.call('POST', '/commercial/merchant/capture', { authorization_id }, 403);
    await bank.call('POST', '/commercial/merchant/void', { authorization_id }, 403);
    await bank.call('POST', '/commercial/merchant/refund', { original_transaction_id: sale }, 403);
    await bank.call('POST', '/commercial/merchant/chargeback', { transaction_id: sale, reason_code: 'FRAUD' }, 403);
    expect((await bank.call('GET', '/commercial/merchant/authorizations')).total).toBe(0);
  });
});
