import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('cloudflare:workers', () => ({ DurableObject: class {} }));

import worker from '../../index';
import { createTransferService } from '../../services/transfers';
import { createBank } from '../helpers/bank';

const usd = (value: number) => ({ value, currency: 'FXUSD' });
const ROUTING = '021000021';

let bank: Awaited<ReturnType<typeof createBank>>;

beforeEach(async () => {
  // Monday 1 June 2026, 14:00 UTC: a banking day, before the ACH cutoff.
  vi.useFakeTimers({ toFake: ['Date'], now: new Date('2026-06-01T14:00:00Z') });
  vi.spyOn(console, 'error').mockImplementation(() => {});
  bank = await createBank(worker);
});

afterEach(async () => {
  await bank.assertBalanced();
  vi.useRealTimers();
});

describe('customers', () => {
  it('requires identity verification before money can leave the bank', async () => {
    const customer = await bank.call(
      'POST',
      '/customers',
      { type: 'INDIVIDUAL', name: 'New Person', legal_first_name: 'New', legal_last_name: 'Person', tax_id: '123456789' },
      201
    );
    expect(customer.tax_id_last4).toBe('6789');
    expect(JSON.stringify(customer)).not.toContain('123456789');

    const account = await bank.account(customer.id, 'CH', 100_000);
    const error = await bank.call('POST', '/cards', { account_id: account, product: 'DEBIT', cardholder_name: 'N P' }, 403);
    expect(error.code).toBe('FB-4006');
  });

  it('prohibits a customer who exactly matches the sanctions list, but only flags a PEP', async () => {
    const make = (first: string, last: string) =>
      bank.call('POST', '/customers', { type: 'INDIVIDUAL', name: `${first} ${last}`, legal_first_name: first, legal_last_name: last }, 201);
    expect((await make('Vantor', 'Kelvane')).risk_rating).toBe('PROHIBITED');
    const pep = await make('Ingrid', 'Vasslow');
    expect(pep.risk_rating).toBe('HIGH');
    expect(pep.pep_status).toBe(true);
  });

  it('tracks beneficial ownership through to completeness', async () => {
    const business = await bank.call('POST', '/customers', { type: 'BUSINESS', name: 'Quill Works', entity_type: 'LLC' }, 201);
    const path = `/customers/${business.id}/beneficial-owners`;
    const person = { legal_first_name: 'A', legal_last_name: 'B', date_of_birth: '1980-01-01' };
    const owner = await bank.call('POST', path, { ...person, kind: 'OWNERSHIP', ownership_bps: 6000 }, 201);
    const control = await bank.call('POST', path, { ...person, kind: 'CONTROL' }, 201);
    await bank.call('POST', path, { ...person, kind: 'OWNERSHIP', ownership_bps: 5000 }, 400);

    expect((await bank.call('GET', path)).check.complete).toBe(false);
    await bank.call('POST', `${path}/${owner.id}/verify`);
    await bank.call('POST', `${path}/${control.id}/verify`);
    expect((await bank.call('GET', path)).check.complete).toBe(true);
  });

  it('paginates without skipping rows that share a timestamp', async () => {
    for (const name of ['One Aa', 'Two Bb', 'Three Cc', 'Four Dd', 'Five Ee']) await bank.customer(name);
    const seen: string[] = [];
    let cursor = '';
    do {
      const page = await bank.call('GET', `/customers?type=INDIVIDUAL&limit=2${cursor && `&cursor=${encodeURIComponent(cursor)}`}`);
      seen.push(...page.customers.map((c: { id: string }) => c.id));
      cursor = page.next_cursor ?? '';
    } while (cursor);
    expect(new Set(seen).size).toBe(5);
    expect(seen).toHaveLength(5);
  });
});

describe('cards', () => {
  async function setup(controls = {}) {
    const owner = await bank.customer();
    const account = await bank.account(owner, 'CH', 1_000_000);
    const merchant = await bank.account(owner, 'MC');
    const { card, secrets } = await bank.call('POST', '/cards', { account_id: account, product: 'DEBIT', cardholder_name: 'Avery Quill', controls }, 201);
    const authorize = (value: number, status = 200, extra = {}) =>
      bank.call('POST', '/commercial/merchant/authorize', { merchant_account: merchant, card_token: card.token, amount: usd(value), ...extra }, status);
    return { owner, account, merchant, card, secrets, authorize };
  }

  it('reveals the PAN once and never stores it', async () => {
    const { card, secrets } = await setup();
    expect(secrets.pan).toMatch(/^9\d{15}$/);
    const row = await bank.db.prepare(`SELECT * FROM cards WHERE id = ?`).bind(card.id).first();
    expect(JSON.stringify(row)).not.toContain(secrets.pan);
  });

  it('enforces controls and returns limit when an authorization is voided', async () => {
    const { card, account, authorize } = await setup({ single_transaction_limit: 50_000, daily_limit: 60_000, blocked_merchant_categories: ['7995'] });
    expect((await authorize(50_001, 422)).decline_reason).toBe('LIMIT_EXCEEDED');
    await authorize(100, 422, { merchant_category_code: '7995' });
    await authorize(100, 422, { international: true });

    const first = await authorize(40_000);
    expect((await authorize(30_000, 422)).decline_reason).toBe('VELOCITY_LIMIT');
    await bank.call('POST', '/commercial/merchant/void', { authorization_id: first.authorization_id });
    expect((await bank.balance(account)).held).toBe(0);
    await authorize(30_000);

    await bank.call('POST', `/cards/${card.id}/block`, { reason: 'LOST' });
    expect((await authorize(100, 422)).decline_reason).toBe('INVALID_CARD');
  });

  it('requires activation for physical cards and replaces with a new number', async () => {
    const { account } = await setup();
    const { card } = await bank.call('POST', '/cards', { account_id: account, product: 'DEBIT', form_factor: 'PHYSICAL', cardholder_name: 'A Q' }, 201);
    expect(card.status).toBe('ISSUED');
    await bank.call('POST', `/cards/${card.id}/activate`, { last4: card.last4 === '0000' ? '1111' : '0000' }, 400);
    await bank.call('POST', `/cards/${card.id}/activate`, { last4: card.last4 });
    const replaced = await bank.call('POST', `/cards/${card.id}/replace`, { reason: 'STOLEN' }, 201);
    expect(replaced.card.replaces_card_id).toBe(card.id);
    expect(replaced.card.token).not.toBe(card.token);
    expect((await bank.call('GET', `/cards/${card.id}`)).status).toBe('CLOSED');
  });

  it('changes only the controls named', async () => {
    const { card } = await setup({ daily_limit: 60_000, international_allowed: true, blocked_merchant_categories: ['7995'] });
    const updated = await bank.call('PATCH', `/cards/${card.id}/controls`, { single_transaction_limit: 1_000 });
    expect(updated.controls).toEqual({ ...card.controls, single_transaction_limit: 1_000 });
  });

  it('does not activate a card by blocking and unblocking it', async () => {
    const { account } = await setup();
    const { card } = await bank.call('POST', '/cards', { account_id: account, product: 'DEBIT', form_factor: 'PHYSICAL', cardholder_name: 'A Q' }, 201);
    await bank.call('POST', `/cards/${card.id}/block`, { reason: 'LOST' });
    expect((await bank.call('POST', `/cards/${card.id}/unblock`)).status).toBe('ISSUED');
  });

  it('refuses a merchant in another currency, and collects fees in the merchant currency', async () => {
    const { owner, merchant } = await setup();
    const euros = await bank.account(owner, 'CH', 0, { currency: 'FXEUR', initial_deposit: { value: 100_000, currency: 'FXEUR' } });
    const euroMerchant = await bank.account(owner, 'MC', 0, { currency: 'FXEUR' });
    const { card } = await bank.call('POST', '/cards', { account_id: euros, product: 'DEBIT', cardholder_name: 'A Q' }, 201);
    const authorize = (merchant_account: string, status: number) =>
      bank.call('POST', '/commercial/merchant/authorize', { merchant_account, card_token: card.token, amount: { value: 10_000, currency: 'FXEUR' } }, status);

    expect((await authorize(merchant, 400)).code).toBe('FB-3005');
    const auth = await authorize(euroMerchant, 200);
    await bank.call('POST', '/commercial/merchant/capture', { authorization_id: auth.authorization_id });
    await bank.advance(1, true);
    expect((await bank.balance(euroMerchant)).ledger).toBe(10_000 - 290 - 30);
  });

  it('charges interest on a revolving credit balance', async () => {
    const { owner, merchant } = await setup();
    const credit = await bank.account(owner, 'CC');
    await bank.call('POST', '/cards', { account_id: credit, product: 'CREDIT', cardholder_name: 'A Q' }, 400);
    const { card } = await bank.call('POST', '/cards', { account_id: credit, product: 'CREDIT', cardholder_name: 'A Q', credit_limit: 200_000 }, 201);
    const auth = await bank.call('POST', '/commercial/merchant/authorize', { merchant_account: merchant, card_token: card.token, amount: usd(100_000) });
    await bank.call('POST', '/commercial/merchant/capture', { authorization_id: auth.authorization_id });
    await bank.advance(30, true);
    // 30 days at 19.99% on F$1,000
    expect((await bank.balance(credit)).ledger).toBe(-100_000 - 1643);
  });

  it('settles the merchant net of processing fees, once', async () => {
    const { merchant, authorize } = await setup();
    const auth = await authorize(100_000);
    await bank.call('POST', '/commercial/merchant/capture', { authorization_id: auth.authorization_id });
    await bank.advance(1, true);
    expect((await bank.balance(merchant)).ledger).toBe(100_000 - 2900 - 30);
    const { settlements } = await bank.call('GET', '/operations/settlements');
    expect(settlements).toHaveLength(1);
    expect(settlements[0].net_amount.value).toBe(97_070);

    await bank.call('POST', '/operations/jobs', { job_name: 'SETTLE_MERCHANTS', business_date: '2026-06-01' }, 409);
    await bank.call('POST', '/operations/jobs', { job_name: 'SETTLE_MERCHANTS', business_date: '2026-06-01', force: true }, 201);
    expect((await bank.balance(merchant)).ledger).toBe(97_070);
  });

  it('releases the hold when an authorization expires', async () => {
    const { account, authorize } = await setup();
    await authorize(40_000);
    expect(await bank.balance(account)).toMatchObject({ available: 960_000, held: 40_000 });
    await bank.advance(8);
    expect(await bank.balance(account)).toMatchObject({ available: 1_000_000, held: 0 });
  });
});

describe('ACH', () => {
  const party = { name: 'Harbor Supply', routing_number: ROUTING, account_last4: '9876' };

  async function setup(deposit = 100_000) {
    const account = await bank.account(await bank.customer(), 'SV', deposit);
    const send = (direction: string, value: number, status = 201, extra = {}) =>
      bank.call('POST', '/transfers/ach', { account_id: account, direction, amount: usd(value), counterparty: party, ...extra }, status);
    return { account, send };
  }

  it('settles credits and debits on the next banking day', async () => {
    const { account, send } = await setup();
    const credit = await send('CREDIT', 30_000);
    const debit = await send('DEBIT', 5_000);
    expect(credit.effective_date).toBe('2026-06-02');
    expect((await bank.balance(account)).ledger).toBe(70_000);
    await bank.advance(2, true);
    expect((await bank.call('GET', `/transfers/ach/${credit.id}`)).status).toBe('SETTLED');
    expect((await bank.call('GET', `/transfers/ach/${debit.id}`)).status).toBe('SETTLED');
    expect((await bank.balance('OP-COMM-ACHSETTL-ZG')).ledger).toBe(0);
    expect((await bank.balance('CH-COMM-EXTERNAL-KS')).ledger).toBe(25_000);
  });

  it('claws back a returned debit even when the money is spent', async () => {
    const { account, send } = await setup(0);
    const debit = await send('DEBIT', 5_000);
    await bank.call('POST', `/transfers/ach/${debit.id}/return`, { return_code: 'R01' }, 400);
    await bank.advance(2, true);
    await bank.call('POST', '/transactions/cash', { account_id: account, type: 'WITHDRAWAL', amount: usd(5_000) }, 201);
    await bank.call('POST', `/transfers/ach/${debit.id}/return`, { return_code: 'R01' });
    expect((await bank.balance(account)).ledger).toBe(-5_000 - 1_500);
    await bank.call('POST', `/transfers/ach/${debit.id}/return`, { return_code: 'R01' }, 400);
  });

  it('honours return windows by reason code', async () => {
    const { send } = await setup();
    const debit = await send('DEBIT', 5_000);
    await bank.advance(10, true);
    const late = await bank.call('POST', `/transfers/ach/${debit.id}/return`, { return_code: 'R01' }, 422);
    expect(late.code).toBe('FB-7007');
    await bank.call('POST', `/transfers/ach/${debit.id}/return`, { return_code: 'R10' });
  });

  it('refunds a credit once when it is canceled twice at the same moment', async () => {
    const { account, send } = await setup();
    const credit = await send('CREDIT', 30_000);
    const service = createTransferService(bank.db);
    const results = await Promise.allSettled([service.cancelAchTransfer(credit.id), service.cancelAchTransfer(credit.id)]);
    expect(results.filter((result) => result.status === 'fulfilled')).toHaveLength(1);
    expect((await bank.balance(account)).ledger).toBe(100_000);
  });

  it('leaves no debit behind when the transfer record cannot be written', async () => {
    const { account, send } = await setup();
    await bank.db.prepare(`CREATE TRIGGER broken BEFORE INSERT ON ach_transfers BEGIN SELECT RAISE(ABORT, 'disk'); END`).run();
    await send('CREDIT', 30_000, 500);
    expect((await bank.balance(account)).ledger).toBe(100_000);
  });

  it('retries settlement after a database error instead of failing the entry', async () => {
    const { send } = await setup();
    const credit = await send('CREDIT', 30_000);
    await bank.db.prepare(`CREATE TRIGGER broken BEFORE INSERT ON transactions WHEN NEW.type = 'SETTLEMENT' BEGIN SELECT RAISE(ABORT, 'busy'); END`).run();
    await bank.advance(2, true);
    expect((await bank.call('GET', `/transfers/ach/${credit.id}`)).status).toBe('SUBMITTED');
    await bank.db.prepare(`DROP TRIGGER broken`).run();
    await bank.call('POST', '/operations/end-of-day', { business_date: '2026-06-02' });
    expect((await bank.call('GET', `/transfers/ach/${credit.id}`)).status).toBe('SETTLED');
  });

  it('refunds a canceled credit and refuses bad input', async () => {
    const { account, send } = await setup();
    const credit = await send('CREDIT', 30_000);
    await bank.call('POST', `/transfers/ach/${credit.id}/cancel`);
    expect((await bank.balance(account)).ledger).toBe(100_000);
    await send('CREDIT', 100, 400, { counterparty: { ...party, routing_number: '123456789' } });
    await send('CREDIT', 100, 403, { counterparty: { ...party, name: 'Kelvane, Vantor' } });
    await send('CREDIT', 100_001, 422);
    expect((await bank.balance(account)).ledger).toBe(100_000);
  });
});

describe('wires', () => {
  const beneficiary = { name: 'Harbor Supply', bank_name: 'Other Bank', account_number_last4: '1111', routing_number: ROUTING };

  it('settles at once with a fee, and recall returns only the principal', async () => {
    const account = await bank.account(await bank.customer(), 'SV', 100_000);
    const wire = await bank.call('POST', '/transfers/wire', { account_id: account, amount: usd(50_000), beneficiary }, 201);
    expect(wire.status).toBe('SETTLED');
    expect(wire.imad).toMatch(/^20260601FAUXBANK\d{6}$/);
    expect((await bank.balance(account)).ledger).toBe(47_500);
    await bank.call('POST', `/transfers/wire/${wire.id}/recall`, { reason: 'Wrong payee' });
    await bank.call('POST', `/transfers/wire/${wire.id}/recall`, { reason: 'Again' }, 400);
    expect((await bank.balance(account)).ledger).toBe(97_500);
  });

  it('holds a possible sanctions match until it is adjudicated', async () => {
    const account = await bank.account(await bank.customer(), 'SV', 100_000);
    const wire = await bank.call('POST', '/transfers/wire', { account_id: account, amount: usd(50_000), beneficiary: { ...beneficiary, name: 'Vantor Kelvan' } }, 202);
    expect(wire.status).toBe('SCREENING');
    await bank.call('POST', `/transfers/wire/${wire.id}/release`, undefined, 403);
    expect((await bank.balance(account)).ledger).toBe(100_000);
    await bank.call('POST', `/regulatory/screenings/${wire.screening_id}/review`, { decision: 'FALSE_POSITIVE', notes: 'Different person' });
    expect((await bank.call('POST', `/transfers/wire/${wire.id}/release`)).status).toBe('SETTLED');
  });
});

describe('loans', () => {
  async function setup(extra = {}) {
    const customer = await bank.customer();
    const account = await bank.account(customer, 'SV', 5_000_000);
    const loan = await bank.call(
      'POST',
      '/loans',
      { customer_id: customer, product: 'PERSONAL', principal: usd(1_200_000), interest_rate_bps: 1200, term_months: 12, disbursement_account_id: account, ...extra },
      201
    );
    const pay = (value: number, status = 201, more = {}) =>
      bank.call('POST', `/loans/${loan.id}/payments`, { amount: usd(value), from_account_id: account, ...more }, status);
    const get = () => bank.call('GET', `/loans/${loan.id}`);
    return { customer, account, loan, pay, get };
  }

  it('carries the debt on the loan account and amortizes exactly', async () => {
    const { account, loan } = await setup();
    expect(loan.payment_amount).toBe(106_619);
    expect((await bank.balance(loan.account_id)).ledger).toBe(-1_200_000);
    expect((await bank.balance(account)).ledger).toBe(6_200_000);
    const { schedule } = await bank.call('GET', `/loans/${loan.id}/schedule`);
    expect(schedule).toHaveLength(12);
    expect(schedule[11].balance_after).toBe(0);
    expect(schedule[0].due_date).toBe('2026-07-01');
  });

  it('applies a payment to interest, principal, escrow, then fees', async () => {
    const { loan, pay, get } = await setup({ product: 'MORTGAGE', escrow: { annual_tax: 60_000, annual_insurance: 60_000 } });
    // 16 days late: one late fee
    await bank.advance(30, true);
    await bank.advance(17, true);
    expect(await get()).toMatchObject({ status: 'DELINQUENT', fees_due: 3900 });

    const interest = Math.trunc((await get()).accrued_interest_micros / 10_000);
    const payment = await pay(loan.payment_amount + 10_000);
    expect(payment).toMatchObject({
      applied_to_interest: interest,
      applied_to_principal: loan.payment_amount - interest,
      applied_to_escrow: 10_000,
      applied_to_fees: 0,
    });
    expect(await get()).toMatchObject({ status: 'ACTIVE', next_due_date: '2026-08-01', fees_due: 3900 });
    expect((await bank.balance('OP-COMM-ESCROWPL-WY')).ledger).toBe(10_000);

    await bank.call('POST', `/loans/${loan.id}/escrow/disburse`, { purpose: 'INSURANCE', amount: 10_001, payee: 'Insurer' }, 422);
    await bank.call('POST', `/loans/${loan.id}/escrow/disburse`, { purpose: 'INSURANCE', amount: 10_000, payee: 'Insurer' });
    expect((await get()).escrow.balance).toBe(0);
  });

  it('moves the due date only once a full installment has arrived', async () => {
    const { loan, pay, get } = await setup();
    await pay(loan.payment_amount - 100);
    expect((await get()).next_due_date).toBe('2026-07-01');
    await pay(100);
    expect((await get()).next_due_date).toBe('2026-08-01');
    // A large prepayment reduces principal, not a year of due dates
    await pay(500_000);
    expect(await get()).toMatchObject({ next_due_date: '2026-09-01', installment_credit: 0 });
  });

  it('closes the loan when the payoff quote is paid', async () => {
    const { loan, pay, get } = await setup();
    await bank.advance(10, true);
    const quote = await bank.call('GET', `/loans/${loan.id}/payoff?payoff_date=2026-06-11`);
    await pay(quote.total_payoff.value + 100_000, 422);
    await pay(quote.total_payoff.value, 201, { idempotency_key: 'payoff' });
    expect(await get()).toMatchObject({ status: 'PAID_OFF', current_principal: 0 });
    expect((await bank.balance(loan.account_id)).ledger).toBe(0);
    await pay(100, 409);
  });

  it('accepts a default payoff quote paid early, collecting only what is owed', async () => {
    const { account, loan, pay, get } = await setup();
    await bank.advance(10, true);
    const owed = (await bank.call('GET', `/loans/${loan.id}/payoff?payoff_date=2026-06-11`)).total_payoff.value;
    const quote = (await bank.call('GET', `/loans/${loan.id}/payoff`)).total_payoff.value;
    expect(quote).toBeGreaterThan(owed);
    const before = (await bank.balance(account)).ledger;

    await pay(quote + 1, 422);
    expect((await pay(quote)).amount.value).toBe(owed);
    expect((await bank.balance(account)).ledger).toBe(before - owed);
    expect(await get()).toMatchObject({ status: 'PAID_OFF', current_principal: 0 });
  });

  it('ages an unpaid loan through default to charge-off', async () => {
    const { loan, get } = await setup();
    for (let i = 0; i < 4; i++) await bank.advance(31, true);
    expect((await get()).status).toBe('DEFAULT');
    for (let i = 0; i < 3; i++) await bank.advance(31, true);
    expect((await get()).status).toBe('CHARGED_OFF');
    expect((await bank.balance(loan.account_id)).ledger).toBe(0);
  });
});

describe('loan cycle', () => {
  it('keeps servicing other loans when one cannot be charged off', async () => {
    const customer = await bank.customer();
    const borrow = () =>
      bank.call('POST', '/loans', { customer_id: customer, product: 'PERSONAL', principal: usd(100_000), interest_rate_bps: 1200, term_months: 12 }, 201);
    const loans = [await borrow(), await borrow(), await borrow()];
    await bank.call('POST', `/accounts/${loans[0].account_id}/freeze`, { reason: 'COMPLIANCE_HOLD' });
    for (let i = 0; i < 7; i++) await bank.advance(31, true);
    const statuses = await Promise.all(loans.map(async (loan) => (await bank.call('GET', `/loans/${loan.id}`)).status));
    expect(statuses).toEqual(['DEFAULT', 'CHARGED_OFF', 'CHARGED_OFF']);
  });
});

describe('sanctioned customers', () => {
  it('cannot move money to another account or spend it by card, though the bank still can', async () => {
    const customer = await bank.customer();
    const account = await bank.account(customer, 'CH', 100_000);
    const elsewhere = await bank.account(await bank.customer('Other Person'), 'CH');
    const merchant = await bank.account(customer, 'MC');
    const { card } = await bank.call('POST', '/cards', { account_id: account, product: 'DEBIT', cardholder_name: 'A Q' }, 201);
    await bank.call('POST', `/customers/${customer}/risk-rating`, { risk_rating: 'PROHIBITED', reason: 'Listed' });

    const move = (type: string, status: number) =>
      bank.call('POST', '/transactions', { type, amount: usd(1_000), debit_account: account, credit_account: elsewhere }, status);
    await move('TRANSFER', 403);
    await move('PAYMENT', 403);
    const declined = await bank.call('POST', '/commercial/merchant/authorize', { merchant_account: merchant, card_token: card.token, amount: usd(1_000) }, 422);
    expect(declined.decline_reason).toBe('FRAUD_SUSPECTED');
    expect((await bank.balance(account)).available).toBe(100_000);
    await move('ADJUSTMENT', 201);
  });

  it('cannot take money out as cash or by conversion', async () => {
    const customer = await bank.customer();
    const dollars = await bank.account(customer, 'SV', 100_000);
    const euros = await bank.account(customer, 'SV', 0, { currency: 'FXEUR' });
    const quote = await bank.call('POST', '/fx/quotes', { sell_currency: 'FXUSD', buy_currency: 'FXEUR', sell_amount: 1_000 }, 201);
    await bank.call('POST', `/customers/${customer}/risk-rating`, { risk_rating: 'PROHIBITED', reason: 'Listed' });
    await bank.call('POST', '/transactions/cash', { account_id: dollars, type: 'WITHDRAWAL', amount: usd(1_000) }, 403);
    await bank.call('POST', '/fx/conversions', { quote_id: quote.id, from_account_id: dollars, to_account_id: euros }, 403);
    expect((await bank.balance(dollars)).ledger).toBe(100_000);
  });
});

describe('foreign exchange', () => {
  it('converts at the quoted rate, once, and cannot create money by round trip', async () => {
    const customer = await bank.customer();
    const dollars = await bank.account(customer, 'SV', 100_000);
    const euros = await bank.account(customer, 'SV', 0, { currency: 'FXEUR' });

    const convert = async (sell: string, buy: string, amount: number, from: string, to: string) => {
      const quote = await bank.call('POST', '/fx/quotes', { sell_currency: sell, buy_currency: buy, sell_amount: amount }, 201);
      await bank.call('POST', '/fx/conversions', { quote_id: quote.id, from_account_id: from, to_account_id: to }, 201);
      return quote;
    };
    const quote = await convert('FXUSD', 'FXEUR', 100_000, dollars, euros);
    expect(quote.buy_amount).toBe(91_540); // 0.92 less a 0.5% spread
    expect(await bank.balance(euros)).toMatchObject({ ledger: 91_540 });
    await bank.call('POST', '/fx/conversions', { quote_id: quote.id, from_account_id: dollars, to_account_id: euros }, 400);

    await convert('FXEUR', 'FXUSD', 91_540, euros, dollars);
    expect((await bank.balance(dollars)).ledger).toBeLessThan(100_000);
  });

  it('refuses expired quotes and accounts in the wrong currency', async () => {
    const customer = await bank.customer();
    const dollars = await bank.account(customer, 'SV', 100_000);
    const other = await bank.account(customer, 'SV');
    const quote = await bank.call('POST', '/fx/quotes', { sell_currency: 'FXUSD', buy_currency: 'FXGBP', buy_amount: 1_000 }, 201);
    await bank.call('POST', '/fx/conversions', { quote_id: quote.id, from_account_id: dollars, to_account_id: other }, 400);
    expect((await bank.balance(dollars)).ledger).toBe(100_000);
    vi.setSystemTime(new Date('2026-06-01T14:02:00Z'));
    const error = await bank.call('POST', '/fx/conversions', { quote_id: quote.id, from_account_id: dollars, to_account_id: other }, 422);
    expect(error.code).toBe('FB-3007');
  });
});

describe('regulatory reporting', () => {
  const cash = (account: string, value: number) =>
    bank.call('POST', '/transactions/cash', { account_id: account, type: 'DEPOSIT', amount: usd(value) }, 201);

  it('reports aggregate daily cash above the threshold', async () => {
    const account = await bank.account(await bank.customer(), 'SV');
    const quiet = await bank.account(await bank.customer('Quiet Saver'), 'SV');
    await cash(account, 600_000);
    await cash(account, 500_000);
    await cash(quiet, 1_000_000); // exactly the threshold is not over it
    await bank.advance(1, true);
    const { reports } = await bank.call('GET', '/regulatory/ctrs');
    expect(reports).toHaveLength(1);
    expect(reports[0]).toMatchObject({ transaction_count: 2, filing_deadline: '2026-06-16' });
    const filed = await bank.call('POST', `/regulatory/ctrs/${reports[0].id}/file`, { notes: 'ok' });
    expect(filed).toMatchObject({ status: 'FILED', review_notes: 'ok' });
  });

  it('raises structuring once per pattern, not once per day', async () => {
    const account = await bank.account(await bank.customer(), 'SV');
    await cash(account, 950_000);
    await bank.advance(1, true);
    await cash(account, 950_000);
    await bank.advance(4, true);
    const { reports } = await bank.call('GET', '/regulatory/sars');
    expect(reports).toHaveLength(1);
    expect(reports[0].activity_type).toBe('STRUCTURING');
    expect(reports[0].narrative).toContain('totalling F$19,000.00');
    expect((await bank.call('GET', '/regulatory/ctrs')).reports).toHaveLength(0);
  });
});

describe('end-of-day cycle', () => {
  it('pays interest, charges fees and cuts reconciling statements at month end', async () => {
    const customer = await bank.customer();
    const savings = await bank.account(customer, 'SV', 1_000_000);
    const checking = await bank.account(customer, 'CH', 50_000);
    await bank.advance(30, true); // all of June

    // 30 days at 4.50% on F$10,000 = F$36.98
    expect((await bank.balance(savings)).ledger).toBe(1_003_698);
    expect((await bank.balance(checking)).ledger).toBe(48_800);

    const { statements } = await bank.call('GET', `/operations/statements?account_id=${savings}`);
    expect(statements).toHaveLength(1);
    expect(statements[0]).toMatchObject({ period_start: '2026-06-01', period_end: '2026-06-30' });
    expect(statements[0].opening_balance.value).toBe(0);
    expect(statements[0].closing_balance.value).toBe(1_003_698);
    expect(statements[0].interest_earned.value).toBe(3_698);

    const { runs } = await bank.call('GET', '/operations/jobs?limit=200');
    expect(runs.filter((run: { status: string }) => run.status !== 'COMPLETED')).toEqual([]);
  });

  it('runs from the cron trigger for the day just ended', async () => {
    const pending: Promise<unknown>[] = [];
    await worker.scheduled({} as never, bank.env as never, { waitUntil: (p: Promise<unknown>) => pending.push(p) } as never);
    await Promise.all(pending);
    const { runs } = await bank.call('GET', '/operations/jobs?business_date=2026-05-31');
    expect(runs).toHaveLength(11); // Sunday, but also a month end
  });

  it('refuses to close out a day that has not ended', async () => {
    const account = await bank.account(await bank.customer(), 'SV', 1_000);
    for (const business_date of ['2026-06-01', '2026-06-02']) {
      await bank.call('POST', '/operations/jobs', { job_name: 'ACCRUE_INTEREST', business_date }, 400);
      await bank.call('POST', '/operations/end-of-day', { business_date }, 400);
      await bank.call('POST', '/operations/statements', { account_id: account, period_start: '2026-06-01', period_end: business_date }, 400);
    }
    const run = await bank.call('POST', '/operations/jobs', { job_name: 'ACCRUE_INTEREST' }, 201);
    expect(run.business_date).toBe('2026-05-31');
  });
});

describe('access control', () => {
  it('limits agents by capability and by account scope', async () => {
    const customer = await bank.customer();
    const account = await bank.account(customer, 'SV', 100_000);
    const token = await bank.register('scoped', 'TREASURY_MANAGEMENT', ['ACH_ORIGINATE', 'TRANSFER_READ', 'JOB_RUN']);
    await bank.call('POST', '/agents/scoped/scope', { account_patterns: ['CH-*'] });
    bank.useToken(token);
    await bank.call('GET', '/customers', undefined, 403);
    await bank.call('POST', '/operations/end-of-day', { business_date: '2026-06-01' }, 403);
    await bank.call('POST', '/transfers/ach', { account_id: account, direction: 'CREDIT', amount: usd(100), counterparty: { name: 'X Y', routing_number: ROUTING, account_last4: '1234' } }, 403);
  });
});

describe('daily amount limit', () => {
  it('is shared across every way of moving money, counting only what succeeds', async () => {
    const account = await bank.account(await bank.customer(), 'SV', 100_000); // counted too
    await bank.db.prepare(`UPDATE agents SET daily_amount_limit = 101000`).run();
    const cash = (value: number, status: number) =>
      bank.call('POST', '/transactions/cash', { account_id: account, type: 'DEPOSIT', amount: usd(value) }, status);
    const ach = (routing_number: string, status: number) =>
      bank.call('POST', '/transfers/ach', { account_id: account, direction: 'CREDIT', amount: usd(600), counterparty: { name: 'Shop', routing_number, account_last4: '1111' } }, status);

    await ach('123456789', 400); // refused, so not counted
    await ach(ROUTING, 201);
    expect((await cash(401, 422)).code).toBe('FB-3002');
    await cash(400, 201);
  });
});

describe('environment reset', () => {
  it('clears every domain and leaves a usable seeded bank', async () => {
    const customer = await bank.customer();
    const account = await bank.account(customer, 'SV', 1_000_000);
    await bank.call('POST', '/cards', { account_id: account, product: 'DEBIT', cardholder_name: 'A' }, 201);
    await bank.call('POST', '/loans', { customer_id: customer, product: 'AUTO', principal: usd(100_000), interest_rate_bps: 500, term_months: 12, disbursement_account_id: account }, 201);
    await bank.advance(30, true);

    await bank.call('POST', '/testing/reset', {});
    await bank.assertBalanced();
    const count = await bank.db.prepare(`SELECT COUNT(*) AS n FROM transactions`).first();
    expect(count!.n).toBe(0);

    const again = await bank.account(await bank.customer(), 'SV', 1_000);
    expect((await bank.balance(again)).ledger).toBe(1_000);

    await bank.call('POST', '/testing/reset', { seed_scenario: 'FULL' });
    const demo = await bank.db.prepare(`SELECT id FROM accounts WHERE owner_id = 'CUST-DEMO-RETAIL' AND type = 'CH'`).first();
    await bank.call('GET', `/accounts/${demo!.id}`);
  });
});
