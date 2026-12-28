import { D1Database } from '@cloudflare/workers-types';
import {
  CurrencyCode,
  ExchangeRate,
  ExecuteFxConversionRequest,
  FxConversion,
  FxQuote,
  FxQuoteStatus,
  FX_QUOTE_TTL_SECONDS,
  GetFxQuoteRequest,
  RateSource,
  RATE_SCALE,
  SetExchangeRateRequest,
  decimalToRate,
  rateToDecimal,
} from '../types';
import { BPS_PER_UNIT } from '../utils/money';
import { generateFxQuoteId, generateUUID } from '../utils/ids';
import { Errors } from '../utils/errors';
import { getNow } from '../utils/clock';
import { createCustomerService } from './customers';
import { createLedgerService } from './ledger';
import { FX_POSITION_ACCOUNTS } from './system-accounts';

/**
 * FX Service
 *
 * Prices currency pairs, holds firm quotes for a short window, and converts by
 * posting two single-currency legs through the bank's position accounts.
 */

export interface FxService {
  listRates(): Promise<ExchangeRate[]>;
  getRate(base: CurrencyCode, quote: CurrencyCode): Promise<ExchangeRate>;
  /** Set a pair's mid rate, along with its reciprocal. */
  setRate(request: SetExchangeRateRequest): Promise<ExchangeRate>;
  createQuote(request: GetFxQuoteRequest, agentId?: string): Promise<FxQuote>;
  getQuote(quoteId: string): Promise<FxQuote | null>;
  executeQuote(request: ExecuteFxConversionRequest, agentId?: string): Promise<FxConversion>;
}

export function createFxService(db: D1Database): FxService {
  const ledger = createLedgerService(db);

  return {
    async listRates() {
      const result = await db
        .prepare(`SELECT * FROM exchange_rates ORDER BY base_currency, quote_currency`)
        .all();
      return (result.results || []).map(mapRowToRate);
    },

    async getRate(base: CurrencyCode, quote: CurrencyCode) {
      const row = await db
        .prepare(`SELECT * FROM exchange_rates WHERE base_currency = ? AND quote_currency = ?`)
        .bind(base, quote)
        .first();
      if (!row) throw Errors.fxRateUnavailable(base, quote);
      return mapRowToRate(row);
    },

    async setRate(request: SetExchangeRateRequest) {
      if (request.base_currency === request.quote_currency) {
        throw Errors.validationError({ quote_currency: ['Currencies must differ'] });
      }

      const midRate = decimalToRate(request.mid_rate);
      const inverse = decimalToRate(1 / request.mid_rate);
      if (midRate <= 0 || inverse <= 0) {
        throw Errors.validationError({ mid_rate: ['Rate is out of range'] });
      }

      const now = (await getNow(db)).toISOString();
      const upsert = (base: CurrencyCode, quote: CurrencyCode, rate: number) =>
        db
          .prepare(
            `INSERT INTO exchange_rates (base_currency, quote_currency, mid_rate, spread_bps, source, as_of)
             VALUES (?, ?, ?, ?, 'MANUAL', ?)
             ON CONFLICT (base_currency, quote_currency) DO UPDATE SET
               mid_rate = excluded.mid_rate, spread_bps = excluded.spread_bps,
               source = excluded.source, as_of = excluded.as_of`
          )
          .bind(base, quote, rate, request.spread_bps, now);

      await db.batch([
        upsert(request.base_currency, request.quote_currency, midRate),
        upsert(request.quote_currency, request.base_currency, inverse),
      ]);

      return this.getRate(request.base_currency, request.quote_currency);
    },

    async createQuote(request: GetFxQuoteRequest, agentId?: string) {
      const market = await this.getRate(request.sell_currency, request.buy_currency);
      // The customer sells the base currency, so they deal on the bank's bid.
      const rate = market.bid_rate;

      // Both roundings favour the bank, so converting back and forth can never
      // create money.
      const sellAmount =
        request.sell_amount ?? Math.ceil((request.buy_amount! * RATE_SCALE) / rate);
      const buyAmount = request.buy_amount ?? Math.floor((sellAmount * rate) / RATE_SCALE);
      if (buyAmount <= 0) {
        throw Errors.invalidAmount('Amount is too small to convert');
      }

      const atMid = Math.round((buyAmount * RATE_SCALE) / market.mid_rate);
      const quoteId = generateFxQuoteId();
      const now = await getNow(db);
      const expiresAt = new Date(now.getTime() + FX_QUOTE_TTL_SECONDS * 1000);

      await db
        .prepare(
          `INSERT INTO fx_quotes (
            id, status, sell_currency, buy_currency, sell_amount, buy_amount,
            rate, mid_rate, spread_cost, agent_id, created_at, expires_at
          ) VALUES (?, 'ACTIVE', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
        )
        .bind(
          quoteId,
          request.sell_currency,
          request.buy_currency,
          sellAmount,
          buyAmount,
          rate,
          market.mid_rate,
          Math.max(0, sellAmount - atMid),
          agentId ?? null,
          now.toISOString(),
          expiresAt.toISOString()
        )
        .run();

      return (await this.getQuote(quoteId))!;
    },

    async getQuote(quoteId: string) {
      const row = await db.prepare(`SELECT * FROM fx_quotes WHERE id = ?`).bind(quoteId).first();
      if (!row) return null;

      const quote = mapRowToQuote(row);
      const now = (await getNow(db)).toISOString();
      return quote.status === 'ACTIVE' && quote.expires_at < now
        ? { ...quote, status: 'EXPIRED' as FxQuoteStatus }
        : quote;
    },

    async executeQuote(request: ExecuteFxConversionRequest, agentId?: string) {
      const quote = await this.getQuote(request.quote_id);
      if (!quote) throw Errors.validationError({ quote_id: ['Quote not found'] });
      if (quote.status === 'EXPIRED') throw Errors.fxQuoteExpired(quote.id, quote.expires_at);
      if (quote.status !== 'ACTIVE') {
        throw Errors.validationError({ quote_id: [`Quote is ${quote.status}`] });
      }

      const source = await ledger.getAccount(request.from_account_id);
      if (!source) throw Errors.accountNotFound(request.from_account_id);
      await createCustomerService(db).assertCanTransact(source.owner_id);

      const now = (await getNow(db)).toISOString();
      const sold = { value: quote.sell_amount, currency: quote.sell_currency };
      const bought = { value: quote.buy_amount, currency: quote.buy_currency };
      const sellId = generateUUID();
      const buyId = generateUUID();
      const memo = `FX ${quote.sell_currency}/${quote.buy_currency} at ${rateToDecimal(quote.rate).toFixed(6)}`;

      // The key on the sell leg guarantees a quote is only ever filled once.
      await ledger.postBatch(
        [
          {
            id: sellId,
            type: 'FX_CONVERSION',
            amount: sold,
            debit_account: request.from_account_id,
            credit_account: FX_POSITION_ACCOUNTS[quote.sell_currency],
            reference: request.reference ?? quote.id,
            memo,
            idempotency_key: `system:FX-${quote.id}`,
            agent_id: agentId,
          },
          {
            id: buyId,
            type: 'FX_CONVERSION',
            amount: bought,
            debit_account: FX_POSITION_ACCOUNTS[quote.buy_currency],
            credit_account: request.to_account_id,
            reference: request.reference ?? quote.id,
            memo,
            parent_transaction_id: sellId,
            agent_id: agentId,
          },
        ],
        [
          db
            .prepare(`UPDATE fx_quotes SET status = 'EXECUTED', executed_at = ? WHERE id = ?`)
            .bind(now, quote.id),
          db
            .prepare(
              `INSERT INTO fx_conversions (
                quote_id, sell_transaction_id, buy_transaction_id, from_account_id, to_account_id,
                sold_amount, sold_currency, bought_amount, bought_currency, rate, agent_id, executed_at
              ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
            )
            .bind(
              quote.id,
              sellId,
              buyId,
              request.from_account_id,
              request.to_account_id,
              sold.value,
              sold.currency,
              bought.value,
              bought.currency,
              quote.rate,
              agentId ?? null,
              now
            ),
        ]
      );

      return {
        quote_id: quote.id,
        sell_transaction_id: sellId,
        buy_transaction_id: buyId,
        sold,
        bought,
        rate: quote.rate,
        rate_display: rateToDecimal(quote.rate).toFixed(6),
        executed_at: now,
      };
    },
  };
}

function mapRowToRate(row: Record<string, unknown>): ExchangeRate {
  const mid = row.mid_rate as number;
  const spread = row.spread_bps as number;
  return {
    base_currency: row.base_currency as CurrencyCode,
    quote_currency: row.quote_currency as CurrencyCode,
    mid_rate: mid,
    bid_rate: Math.floor(mid * (1 - spread / BPS_PER_UNIT)),
    ask_rate: Math.ceil(mid * (1 + spread / BPS_PER_UNIT)),
    spread_bps: spread,
    source: row.source as RateSource,
    as_of: row.as_of as string,
  };
}

function mapRowToQuote(row: Record<string, unknown>): FxQuote {
  return {
    id: row.id as string,
    status: row.status as FxQuoteStatus,
    sell_currency: row.sell_currency as CurrencyCode,
    buy_currency: row.buy_currency as CurrencyCode,
    sell_amount: row.sell_amount as number,
    buy_amount: row.buy_amount as number,
    rate: row.rate as number,
    mid_rate: row.mid_rate as number,
    spread_cost: row.spread_cost as number,
    created_at: row.created_at as string,
    expires_at: row.expires_at as string,
    executed_at: (row.executed_at as string) ?? undefined,
  };
}
