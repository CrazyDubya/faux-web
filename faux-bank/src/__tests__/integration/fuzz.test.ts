import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('cloudflare:workers', () => ({ DurableObject: class {} }));

import worker from '../../index';
import { SYSTEM_ACCOUNTS } from '../../services/system-accounts';
import { createBank } from '../helpers/bank';

/**
 * Seeded random requests. Whatever is asked, in whatever order and however much
 * at once, no request may crash and the books must reconcile afterwards.
 */

const SEEDS = (process.env.FUZZ_SEEDS ?? '1,2,3').split(',').map(Number);

/** Mulberry32: small, repeatable random numbers. */
function randomFrom(seed: number) {
  return () => {
    seed = (seed + 0x6d2b79f5) | 0;
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

let bank: Awaited<ReturnType<typeof createBank>>;
let admin: string;
let crashes: string[];

/* eslint-disable @typescript-eslint/no-explicit-any */
async function send(method: string, path: string, body?: unknown): Promise<any> {
  const response: Response = await worker.fetch(
    new Request(`http://bank/v1${path}`, {
      method,
      headers: { Authorization: `Bearer ${admin}`, 'Content-Type': 'application/json' },
      body: method === 'GET' ? undefined : typeof body === 'string' ? body : JSON.stringify(body ?? {}),
    }),
    bank.env as never,
    undefined as never
  );
  const text = await response.text();
  if (response.status >= 500) {
    const cause = vi.mocked(console.error).mock.calls.at(-1)?.[1];
    crashes.push(`${method} ${path} ${JSON.stringify(body)} -> ${response.status} ${text} (${cause})`);
  }
  try {
    return { status: response.status, ...JSON.parse(text) };
  } catch {
    crashes.push(`${method} ${path} ${JSON.stringify(body)} -> not JSON: ${text}`);
    return {};
  }
}

const sum = async (sql: string, ...params: unknown[]) =>
  ((await bank.db.prepare(sql).bind(...params).first())?.n as number) ?? 0;

/** Every record of money agrees with the ledger. */
async function assertReconciled() {
  await bank.assertBalanced();
  const off = await bank.db
    .prepare(
      `SELECT id, balance_ledger, balance_available, balance_held,
         (SELECT COALESCE(SUM(amount - amount_captured), 0) FROM authorizations
          WHERE customer_account_id = a.id AND status = 'APPROVED') AS holds,
         (SELECT COALESCE(SUM(amount), 0) FROM transactions WHERE credit_account_id = a.id)
           - (SELECT COALESCE(SUM(amount), 0) FROM transactions WHERE debit_account_id = a.id) AS entries
       FROM accounts a
       WHERE balance_available + balance_held != balance_ledger OR balance_held != holds
          OR balance_ledger != entries + CASE WHEN id = ? THEN 100000000000 ELSE 0 END`
    )
    .bind(SYSTEM_ACCOUNTS.LIQUIDITY)
    .all();
  expect(off.results, 'accounts that disagree with their entries or holds').toEqual([]);

  const loans = await bank.db
    .prepare(
      `SELECT l.id, current_principal, balance_ledger FROM loans l JOIN accounts a ON a.id = l.account_id
       WHERE balance_ledger != -current_principal`
    )
    .all();
  expect(loans.results, 'loans that disagree with their accounts').toEqual([]);

  expect((await bank.balance(SYSTEM_ACCOUNTS.ESCROW_POOL)).ledger).toBe(await sum(`SELECT SUM(escrow_balance) AS n FROM loans`));
  expect((await bank.balance(SYSTEM_ACCOUNTS.ACH_SETTLEMENT)).ledger).toBe(
    await sum(`SELECT SUM(amount) AS n FROM ach_transfers WHERE direction = 'CREDIT' AND status IN ('PENDING', 'SUBMITTED')`)
  );
  const batches = await bank.db
    .prepare(
      `SELECT * FROM ach_batches b WHERE status = 'OPEN' AND (
         entry_count != (SELECT COUNT(*) FROM ach_transfers WHERE batch_id = b.id AND status = 'PENDING') OR
         total_credits + total_debits != (SELECT COALESCE(SUM(amount), 0) FROM ach_transfers WHERE batch_id = b.id AND status = 'PENDING'))`
    )
    .all();
  expect(batches.results, 'batches that disagree with their entries').toEqual([]);

  const overReturned = await bank.db
    .prepare(
      `SELECT p.id FROM transactions p JOIN transactions r ON r.parent_transaction_id = p.id AND r.type IN ('REFUND', 'CHARGEBACK')
       WHERE r.id NOT IN (SELECT provisional_credit_transaction_id FROM disputes
         WHERE status = 'RESOLVED_MERCHANT' AND provisional_credit_transaction_id IS NOT NULL)
       GROUP BY p.id HAVING SUM(r.amount) > p.amount`
    )
    .all();
  expect(overReturned.results, 'payments returned more than once').toEqual([]);

  const overLimit = await bank.db
    .prepare(`SELECT c.id FROM cards c JOIN card_spend s ON s.card_id = c.id WHERE s.amount_authorized > c.daily_limit`)
    .all();
  expect(overLimit.results, 'cards over their daily limit').toEqual([]);
}

beforeEach(async () => {
  vi.useFakeTimers({ toFake: ['Date'], now: new Date('2026-06-01T14:00:00Z') });
  vi.spyOn(console, 'error').mockImplementation(() => {});
  vi.spyOn(console, 'log').mockImplementation(() => {});
  bank = await createBank(worker);
  admin = bank.useToken('');
  bank.useToken(admin);
  crashes = [];
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.useRealTimers();
});

for (const seed of SEEDS) {
  it(`keeps the books straight under random overlapping activity (seed ${seed})`, async () => {
    const random = randomFrom(seed);
    const pick = <T>(items: T[]): T => items[Math.floor(random() * items.length)];
    const usd = () => ({ value: pick([1, 99, 1_000, 5_000, 20_000, 60_000, 250_000]), currency: 'FXUSD' });

    const people = [await bank.customer('Avery Quill'), await bank.customer('Shop Keeper')];
    const accounts: string[] = [];
    for (const person of people) {
      for (const type of ['CH', 'SV', 'CH']) accounts.push(await bank.account(person, type, 300_000));
    }
    const merchants = [await bank.account(people[1], 'MC', 10_000), await bank.account(people[0], 'MC')];
    const tokens: string[] = [];
    const cards: string[] = [];
    for (const account of accounts) {
      const { card } = await bank.call('POST', '/cards', { account_id: account, product: 'DEBIT', cardholder_name: 'A', controls: { daily_limit: 100_000 } }, 201);
      tokens.push(card.token);
      cards.push(card.id);
    }
    const loans: string[] = [];
    const seen: Record<'auth' | 'payment' | 'ach' | 'wire' | 'dispute', string[]> = { auth: [], payment: [], ach: [], wire: [], dispute: [] };
    const remember = (kind: keyof typeof seen, id?: string) => void (id && seen[kind].push(id));
    const counterparty = { name: 'Outside Party', routing_number: '021000021', account_last4: '9999' };
    const key = () => (random() < 0.3 ? { idempotency_key: `k${Math.floor(random() * 10)}` } : {});
    const some = () => (random() < 0.5 ? { amount: usd() } : {});

    const actions: (() => Promise<unknown>)[] = [
      async () => remember('payment', (await send('POST', '/transactions', { type: pick(['PAYMENT', 'TRANSFER', 'FEE', 'ADJUSTMENT']), amount: usd(), debit_account: pick(accounts), credit_account: pick([...accounts, ...merchants]), ...key() })).id),
      () => send('POST', '/transactions/cash', { account_id: pick(accounts), type: pick(['DEPOSIT', 'WITHDRAWAL']), amount: usd(), ...key() }),
      async () => remember('auth', (await send('POST', '/commercial/merchant/authorize', { merchant_account: pick(merchants), card_token: pick(tokens), amount: usd() })).authorization_id),
      async () => remember('payment', (await send('POST', '/commercial/merchant/capture', { authorization_id: pick(seen.auth) ?? 'x', ...some() })).transaction_id),
      () => send('POST', '/commercial/merchant/void', { authorization_id: pick(seen.auth) ?? 'x' }),
      () => send('POST', '/commercial/merchant/refund', { original_transaction_id: pick(seen.payment), ...some() }),
      async () => remember('dispute', (await send('POST', '/commercial/merchant/chargeback', { transaction_id: pick(seen.payment), reason_code: 'FRAUD', ...some() })).chargeback_id),
      async () => remember('dispute', (await send('POST', '/compliance/disputes', { transaction_id: pick(seen.payment), reason: 'FRAUD' })).dispute_id),
      () => send('POST', `/compliance/disputes/${pick(seen.dispute)}/resolve`, { resolution: pick(['CUSTOMER', 'MERCHANT']) }),
      async () => remember('ach', (await send('POST', '/transfers/ach', { account_id: pick(accounts), direction: pick(['CREDIT', 'DEBIT']), sec_code: 'PPD', settlement_speed: pick(['STANDARD', 'SAME_DAY']), amount: usd(), counterparty, ...key() })).id),
      () => send('POST', `/transfers/ach/${pick(seen.ach)}/cancel`),
      () => send('POST', `/transfers/ach/${pick(seen.ach)}/return`, { return_code: pick(['R01', 'R10']) }),
      async () => remember('wire', (await send('POST', '/transfers/wire', { account_id: pick(accounts), wire_type: 'DOMESTIC', amount: usd(), beneficiary: { name: pick(['Outside Party', 'Vantor Kelvan']), account_number_last4: '9999', bank_name: 'B', routing_number: '021000021' }, ...key() })).id),
      () => send('POST', `/transfers/wire/${pick(seen.wire)}/${pick(['release', 'reject', 'recall'])}`, { reason: 'x' }),
      async () => {
        const loan = await send('POST', '/loans', { customer_id: people[0], product: pick(['PERSONAL', 'MORTGAGE']), principal: { value: 200_000, currency: 'FXUSD' }, interest_rate_bps: 900, term_months: 6, disbursement_account_id: accounts[0], escrow: { annual_tax: 12_000 } });
        if (loan.id) loans.push(loan.id);
      },
      () => send('POST', `/loans/${pick(loans)}/payments`, { amount: usd(), from_account_id: pick(accounts), principal_only: random() < 0.2, ...key() }),
      async () => {
        const quote = await send('GET', `/loans/${pick(loans)}/payoff`);
        if (quote.total_payoff) await send('POST', `/loans/${quote.loan_id}/payments`, { amount: quote.total_payoff, from_account_id: pick(accounts) });
      },
      () => send('POST', `/loans/${pick(loans)}/escrow/disburse`, { purpose: 'INSURANCE', payee: 'x', amount: 500 }),
      () => send('POST', `/accounts/${pick([...accounts, ...merchants])}/${pick(['freeze', 'unfreeze', 'unfreeze', 'unfreeze', 'unfreeze', random() < 0.2 ? 'close' : 'unfreeze'])}`, { reason: 'CUSTOMER_REQUEST' }),
      () => send('POST', `/cards/${pick(cards)}/${pick(['block', 'unblock', 'unblock'])}`, { reason: 'LOST' }),
      async () => {
        const day = new Date(Date.now() - 86_400_000).toISOString().slice(0, 10);
        await send('POST', '/operations/end-of-day', { business_date: day });
      },
    ];

    for (let round = 0; round < 50; round++) {
      await Promise.all(Array.from({ length: 8 }, () => pick(actions)()));
      if (round % 5 === 4) vi.setSystemTime(Date.now() + 86_400_000 * pick([1, 1, 3, 20]));
    }
    await assertReconciled();
    expect(crashes).toEqual([]);
    expect(await sum(`SELECT COUNT(*) AS n FROM transactions`)).toBeGreaterThan(40);
  });
}

describe('malformed requests', () => {
  it('never crash the bank', async () => {
    const owner = await bank.customer();
    const account = await bank.account(owner, 'CH', 100_000);
    const JUNK: unknown[] = [
      null, '', 'x', -1, 0, 1.5, 1e21, Number.MAX_SAFE_INTEGER, true, [], {}, [null], "'; DROP TABLE accounts; --",
      'é'.repeat(300), '\u0000', '2026-02-31', '9999-12-31', 'system:x', { value: -5, currency: 'FXUSD' },
      { value: 1e15, currency: 'FXUSD' }, { value: 1, currency: 'USD' }, account, SYSTEM_ACCOUNTS.EXTERNAL,
    ];
    const amount = { value: 100, currency: 'FXUSD' };
    const id = '00000000-0000-4000-8000-000000000000';
    const counterparty = { name: 'O P', routing_number: '021000021', account_last4: '9999' };
    const beneficiary = { name: 'O P', account_number_last4: '9999', bank_name: 'B', routing_number: '021000021' };
    const { card } = await bank.call('POST', '/cards', { account_id: account, product: 'DEBIT', cardholder_name: 'A' }, 201);
    const loan = await bank.call('POST', '/loans', { customer_id: owner, product: 'MORTGAGE', principal: amount, interest_rate_bps: 0, term_months: 1 }, 201);

    const requests: [string, string, Record<string, unknown>][] = [
      ['POST', '/accounts', { type: 'CH', segment: 'RETL', owner_id: owner, name: 'n', currency: 'FXUSD', initial_deposit: amount }],
      ['PATCH', `/accounts/${account}`, { name: 'n', preferences: {} }],
      ['POST', '/transactions', { type: 'PAYMENT', amount, debit_account: account, credit_account: account, reference: 'r', memo: 'm', idempotency_key: 'k' }],
      ['POST', '/transactions/cash', { account_id: account, type: 'DEPOSIT', amount, memo: 'm', idempotency_key: 'k2' }],
      ['POST', '/customers', { type: 'INDIVIDUAL', name: 'N M', legal_first_name: 'N', legal_last_name: 'M', date_of_birth: '1980-01-01', tax_id: '123456789', email: 'a@b.test', phones: [], addresses: [] }],
      ['PATCH', `/customers/${owner}`, { name: 'N N', email: 'a@b.test', status: 'ACTIVE', metadata: {}, phones: [], addresses: [] }],
      ['POST', `/customers/${owner}/beneficial-owners`, { kind: 'OWNERSHIP', legal_first_name: 'a', legal_last_name: 'b', date_of_birth: '1980-01-01', ownership_bps: 1 }],
      ['POST', `/customers/${owner}/risk-rating`, { risk_rating: 'LOW', reason: 'x', pep_status: false }],
      ['POST', '/cards', { account_id: account, product: 'DEBIT', form_factor: 'VIRTUAL', cardholder_name: 'A', controls: {}, validity_months: 1, metadata: {} }],
      ['PATCH', `/cards/${card.id}/controls`, { daily_limit: 5, monthly_limit: 5, single_transaction_limit: 5, blocked_merchant_categories: [], online_allowed: true }],
      ['POST', '/commercial/merchant/authorize', { merchant_account: account, card_token: card.token, amount, order_reference: 'o', merchant_category_code: '1', channel: 'ATM', metadata: {} }],
      ['POST', '/commercial/merchant/capture', { authorization_id: 'a', amount }],
      ['POST', '/commercial/merchant/refund', { original_transaction_id: id, amount, reason: 'x' }],
      ['POST', '/transfers/ach', { account_id: account, direction: 'CREDIT', sec_code: 'PPD', settlement_speed: 'STANDARD', amount, counterparty, effective_date: '2026-06-03', addenda: 'a', idempotency_key: 'k3', metadata: {} }],
      ['POST', '/transfers/wire', { account_id: account, wire_type: 'DOMESTIC', amount, beneficiary, purpose: 'p', reference: 'r', idempotency_key: 'k4' }],
      ['POST', '/loans', { customer_id: owner, product: 'PERSONAL', principal: amount, interest_rate_bps: 1, term_months: 2, payment_day: 1, first_payment_date: '2026-08-01', disbursement_account_id: account, escrow: { annual_tax: 1 } }],
      ['POST', `/loans/${loan.id}/payments`, { amount, from_account_id: account, principal_only: false, idempotency_key: 'k5' }],
      ['PATCH', `/loans/${loan.id}/escrow`, { annual_tax: 1, annual_insurance: 1 }],
      ['PUT', '/fx/rates', { base_currency: 'FXUSD', quote_currency: 'FXEUR', mid_rate: 0.9, spread_bps: 10 }],
      ['POST', '/fx/quotes', { sell_currency: 'FXUSD', buy_currency: 'FXEUR', sell_amount: 100 }],
      ['POST', '/fx/conversions', { quote_id: 'q', from_account_id: account, to_account_id: account }],
      ['POST', '/compliance/disputes', { transaction_id: id, reason: 'FRAUD', description: 'd' }],
      ['POST', '/compliance/kyc/verify', { customer_id: owner, verification_type: 'IDENTITY', documents: [] }],
      ['POST', '/regulatory/screenings', { name: 'n', country: 'US', customer_id: owner, reference_id: 'r' }],
      ['POST', '/regulatory/sars', { customer_id: owner, activity_type: 'STRUCTURING', suspect_identified: true, amount: { value: 1_000_000, currency: 'FXUSD' }, transaction_ids: [], account_ids: [], activity_start_date: '2026-05-01', activity_end_date: '2026-05-02', narrative: 'n' }],
      ['POST', '/operations/jobs', { job_name: 'AGGREGATE_CTR', business_date: '2026-05-31', force: true }],
      ['POST', '/operations/statements', { account_id: account, period_start: '2026-05-01', period_end: '2026-05-31' }],
      ['PATCH', '/operations/config', { wire_domestic_fee: 1 }],
      ['POST', '/agents/register', { agent_id: 'fuzz-agent', agent_type: 'ANALYTICS', capabilities_requested: [], rate_limits: {} }],
      ['POST', '/agents/admin/scope', { transaction_types: [], amount_limits: { single_transaction: 100_000_000 } }],
      ['POST', '/testing/network/inject-failure', { network: 'FAUXMASTER', failure_type: 'TIMEOUT', probability: 0, duration_seconds: 1, filter: {} }],
      ['POST', '/testing/time/advance', { advance_by: 'PT1S', advance_to: '2026-06-01T14:00:01Z', run_jobs: false }],
    ];
    for (const [method, path, valid] of requests) {
      for (const body of ['', '{', 'null', '[]', '"x"']) await send(method, path, body);
      for (const field of Object.keys(valid)) {
        for (const junk of JUNK) await send(method, path, { ...valid, [field]: junk });
      }
    }
    for (const path of [
      '/accounts', '/transactions', '/customers', '/cards', '/transfers/ach', '/transfers/wire', '/transfers/ach/batches', '/loans',
      '/commercial/merchant/authorizations', '/compliance/disputes', '/compliance/kyc', '/regulatory/ctrs', '/regulatory/sars',
      '/regulatory/screenings', '/operations/jobs', '/operations/settlements', `/accounts/${account}/transactions`, '/loans/preview',
    ]) {
      for (const query of ['limit=0', 'limit=1e9', 'limit=x', 'cursor=x', 'cursor=%7C%7C', 'cursor=%00', "q=%27%25_", 'status=x', 'from=x', 'customer_id=%27', 'principal=1e300&interest_rate_bps=1&term_months=480']) {
        await send('GET', `${path}?${query}`);
      }
    }
    for (const path of ['/accounts/x', '/accounts/x/balance', '/customers/x', '/cards/x', '/transfers/ach/x', '/transfers/wire/x', '/loans/x', '/loans/x/payoff', `/loans/${loan.id}/payoff?payoff_date=9999-12-31`, '/transactions/x', '/operations/statements/x', '/regulatory/sars/x', '/agents/x', '/%00', '/accounts/%E0%A4%A']) {
      await send('GET', path);
    }
    expect([...new Set(crashes)].slice(0, 20)).toEqual([]);
    await bank.assertBalanced();
  }, 60_000);
});
