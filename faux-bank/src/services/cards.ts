import { D1Database, D1PreparedStatement } from '@cloudflare/workers-types';
import {
  Card,
  CardStatus,
  CardControls,
  CardBlockReason,
  IssueCardRequest,
  ActivateCardRequest,
  SetCardPinRequest,
  BlockCardRequest,
  ReplaceCardRequest,
  UpdateCardControlsRequest,
  IssuedCardSecrets,
  CardSpendSnapshot,
  DeclineReason,
  CurrencyCode,
} from '../types';
import {
  generateCardId,
  generateCardToken,
  generatePan,
  generateCvv,
  generateLogId,
  hashToken,
  FAUX_CARD_BINS,
} from '../utils/ids';
import { Errors } from '../utils/errors';
import { isValidAccountId } from '../utils/account-id';
import { addMonths, toBusinessDate } from '../utils/dates';
import { getNow } from '../utils/clock';
import { accountScope, AccountScope } from './account-scope';
import { createCustomerService } from './customers';
import { PostingCondition } from './ledger';

/**
 * Card Service
 *
 * Issues and administers payment cards. The primary account number is
 * generated at issuance, returned exactly once, and never persisted — the
 * database keeps only the issuer prefix, the last four digits, and a salted
 * hash for matching a presented number back to its card.
 */

export interface IssuedCard {
  card: Card;
  secrets: IssuedCardSecrets;
}

export interface ListCardsOptions {
  scope?: AccountScope;
  account_id?: string;
  customer_id?: string;
  status?: CardStatus;
  limit?: number;
}

/** Outcome of evaluating a card's own controls at authorization time. */
export interface CardControlCheck {
  approved: boolean;
  decline_reason?: DeclineReason;
  detail?: string;
}

export interface CardAuthorizationContext {
  amount: number;
  merchant_category_code?: string;
  international?: boolean;
  atm?: boolean;
  online?: boolean;
}

export interface CardService {
  issueCard(request: IssueCardRequest, agentId?: string): Promise<IssuedCard>;
  getCard(cardId: string): Promise<Card | null>;
  getCardByToken(token: string): Promise<Card | null>;
  listCards(options?: ListCardsOptions): Promise<Card[]>;
  activateCard(cardId: string, request: ActivateCardRequest, agentId?: string): Promise<Card>;
  setPin(cardId: string, request: SetCardPinRequest, agentId?: string): Promise<Card>;
  blockCard(cardId: string, request: BlockCardRequest, agentId?: string): Promise<Card>;
  unblockCard(cardId: string, agentId?: string): Promise<Card>;
  replaceCard(cardId: string, request: ReplaceCardRequest, agentId?: string): Promise<IssuedCard>;
  updateControls(
    cardId: string,
    request: UpdateCardControlsRequest,
    agentId?: string
  ): Promise<Card>;
  /** Evaluate card status, expiry and spend controls for an authorization. */
  checkControls(cardId: string, context: CardAuthorizationContext): Promise<CardControlCheck>;
  /**
   * Count spend against the card's rolling limits: the condition under which it
   * fits, and the statement recording it, for the batch that places the hold.
   */
  spend(cardId: string, amount: number, at: string): {
    fits: PostingCondition;
    record: D1PreparedStatement;
  };
  getSpendSnapshot(cardId: string): Promise<CardSpendSnapshot>;
  /** Mark every card past its expiration date as expired. */
  expireCards(asOf: Date): Promise<number>;
}

/** Ledger account types each card product may draw on. */
const PRODUCT_ACCOUNT_TYPES: Record<Card['product'], string[]> = {
  DEBIT: ['CH', 'SV', 'MM'],
  CREDIT: ['CC', 'LC'],
  PREPAID: ['CH'],
};

const DEFAULT_CONTROLS: CardControls = {
  single_transaction_limit: 100000,
  daily_limit: 500000,
  monthly_limit: 5000000,
  allowed_merchant_categories: [],
  blocked_merchant_categories: [],
  international_allowed: false,
  atm_allowed: true,
  online_allowed: true,
  contactless_allowed: true,
};

export function createCardService(db: D1Database): CardService {
  /** Create a card row and return its one-time secrets. */
  async function issue(
    request: IssueCardRequest,
    options: { replacesCardId?: string },
    agentId?: string
  ): Promise<IssuedCard> {
    if (!isValidAccountId(request.account_id)) {
      throw Errors.invalidAccountFormat(request.account_id);
    }

    const account = await assertIssuable(request.account_id);

    if (!PRODUCT_ACCOUNT_TYPES[request.product].includes(account.type as string)) {
      throw Errors.validationError({
        product: [`A ${request.product} card cannot be issued on a ${account.type} account`],
      });
    }
    if (request.credit_limit !== undefined && request.product !== 'CREDIT') {
      throw Errors.validationError({ credit_limit: ['Only CREDIT cards carry a credit limit'] });
    }
    if (request.product === 'CREDIT' && !request.credit_limit && !options.replacesCardId) {
      throw Errors.validationError({ credit_limit: ['CREDIT cards require a credit limit'] });
    }

    const bin = FAUX_CARD_BINS[request.network];
    const pan = generatePan(bin);
    const cvv = generateCvv();
    const token = generateCardToken();
    const cardId = generateCardId();
    const now = await getNow(db);
    const nowIso = now.toISOString();

    const expiry = addMonths(toBusinessDate(nowIso), request.validity_months);
    const expiryYear = Number(expiry.slice(0, 4));
    const expiryMonth = Number(expiry.slice(5, 7));

    const controls: CardControls = { ...DEFAULT_CONTROLS, ...(request.controls ?? {}) };

    // A virtual card can be used the moment it is created; a physical card
    // ships inert and must be activated by the cardholder.
    const status: CardStatus = request.form_factor === 'VIRTUAL' ? 'ACTIVE' : 'ISSUED';

    await db
      .prepare(
        `INSERT INTO cards (
          id, account_id, customer_id, network, product, form_factor,
          status, token, bin, last4, pan_hash, expiry_month, expiry_year,
          cardholder_name,
          single_transaction_limit, daily_limit, monthly_limit,
          allowed_merchant_categories, blocked_merchant_categories,
          international_allowed, atm_allowed, online_allowed, contactless_allowed,
          replaces_card_id, metadata, created_at, updated_at, issued_at, activated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .bind(
        cardId,
        request.account_id,
        account.owner_id as string,
        request.network,
        request.product,
        request.form_factor,
        status,
        token,
        bin,
        pan.slice(-4),
        await hashToken(pan),
        expiryMonth,
        expiryYear,
        request.cardholder_name,
        controls.single_transaction_limit,
        controls.daily_limit,
        controls.monthly_limit,
        JSON.stringify(controls.allowed_merchant_categories),
        JSON.stringify(controls.blocked_merchant_categories),
        controls.international_allowed ? 1 : 0,
        controls.atm_allowed ? 1 : 0,
        controls.online_allowed ? 1 : 0,
        controls.contactless_allowed ? 1 : 0,
        options.replacesCardId ?? null,
        request.metadata ? JSON.stringify(request.metadata) : null,
        nowIso,
        nowIso,
        nowIso,
        status === 'ACTIVE' ? nowIso : null
      )
      .run();

    // The credit line is the amount the account may run negative.
    if (request.credit_limit) {
      await db
        .prepare(`UPDATE accounts SET overdraft_limit = ?, updated_at = ? WHERE id = ?`)
        .bind(request.credit_limit, nowIso, request.account_id)
        .run();
    }

    await logCardEvent(db, cardId, 'ISSUED', null, agentId, {
      product: request.product,
      form_factor: request.form_factor,
      replaces: options.replacesCardId ?? null,
    });

    const card = await loadCard(db, cardId);
    if (!card) throw Errors.internalError('Card issuance did not persist');

    return {
      card,
      secrets: {
        pan,
        cvv,
        expiry: `${String(expiryMonth).padStart(2, '0')}/${String(expiryYear).slice(-2)}`,
      },
    };
  }

  /** Throw if a card could not be issued on the account right now. */
  async function assertIssuable(accountId: string) {
    const account = await db
      .prepare(`SELECT id, owner_id, status, type FROM accounts WHERE id = ?`)
      .bind(accountId)
      .first();

    if (!account) throw Errors.accountNotFound(accountId);
    if (account.status === 'CLOSED') throw Errors.accountClosed(accountId);
    if (account.status === 'FROZEN') throw Errors.accountFrozen(accountId);
    await createCustomerService(db).assertCanTransact(account.owner_id as string);
    return account;
  }

  return {
    async issueCard(request: IssueCardRequest, agentId?: string) {
      return issue(request, {}, agentId);
    },

    async getCard(cardId: string) {
      return loadCard(db, cardId);
    },

    async getCardByToken(token: string) {
      const row = await db.prepare(`SELECT * FROM cards WHERE token = ?`).bind(token).first();
      return row ? mapRowToCard(row) : null;
    },

    async listCards(options: ListCardsOptions = {}) {
      const scope = options.scope ?? accountScope(null);
      let query = `SELECT * FROM cards WHERE ${scope.on('account_id')}`;
      const params: unknown[] = [...scope.params()];

      if (options.account_id) {
        query += ` AND account_id = ?`;
        params.push(options.account_id);
      }
      if (options.customer_id) {
        query += ` AND customer_id = ?`;
        params.push(options.customer_id);
      }
      if (options.status) {
        query += ` AND status = ?`;
        params.push(options.status);
      }

      query += ` ORDER BY created_at DESC LIMIT ?`;
      params.push(Math.min(options.limit ?? 50, 200));

      const result = await db.prepare(query).bind(...params).all();
      return (result.results || []).map(mapRowToCard);
    },

    async activateCard(cardId: string, request: ActivateCardRequest, agentId?: string) {
      const card = await requireCard(db, cardId);

      if (card.status !== 'ISSUED') {
        throw Errors.validationError({
          status: [`Cannot activate a card in ${card.status} status`],
        });
      }

      // The cardholder confirms the last four digits from the physical card.
      if (request.last4 !== card.last4) {
        throw Errors.validationError({
          last4: ['Last four digits do not match this card'],
        });
      }

      const now = (await getNow(db)).toISOString();
      await db
        .prepare(`UPDATE cards SET status = 'ACTIVE', activated_at = ?, updated_at = ? WHERE id = ?`)
        .bind(now, now, cardId)
        .run();

      await logCardEvent(db, cardId, 'ACTIVATED', null, agentId);
      return requireCard(db, cardId);
    },

    async setPin(cardId: string, request: SetCardPinRequest, agentId?: string) {
      const card = await requireCard(db, cardId);

      if (card.status === 'CLOSED' || card.status === 'EXPIRED') {
        throw Errors.cardNotActive(cardId, card.status);
      }

      // Salting with the card ID means two cards sharing a PIN do not share a hash.
      const pinHash = await hashToken(`${cardId}:${request.pin}`);
      const now = (await getNow(db)).toISOString();

      await db
        .prepare(`UPDATE cards SET pin_hash = ?, updated_at = ? WHERE id = ?`)
        .bind(pinHash, now, cardId)
        .run();

      await logCardEvent(db, cardId, 'PIN_SET', null, agentId);
      return requireCard(db, cardId);
    },

    async blockCard(cardId: string, request: BlockCardRequest, agentId?: string) {
      const card = await requireCard(db, cardId);

      if (card.status === 'CLOSED') {
        throw Errors.validationError({ status: ['Card is already closed'] });
      }
      // Lifting the block later would otherwise bring the card back to life.
      if (card.status === 'EXPIRED' && !request.permanent) {
        throw Errors.validationError({ status: ['Card has expired'] });
      }

      const now = (await getNow(db)).toISOString();
      const status: CardStatus = request.permanent ? 'CLOSED' : 'SUSPENDED';

      await db
        .prepare(
          `UPDATE cards SET status = ?, block_reason = ?, closed_at = ?, updated_at = ? WHERE id = ?`
        )
        .bind(status, request.reason, request.permanent ? now : null, now, cardId)
        .run();

      await logCardEvent(
        db,
        cardId,
        request.permanent ? 'CLOSED' : 'SUSPENDED',
        request.reason,
        agentId
      );
      return requireCard(db, cardId);
    },

    async unblockCard(cardId: string, agentId?: string) {
      const card = await requireCard(db, cardId);

      if (card.status !== 'SUSPENDED') {
        throw Errors.validationError({
          status: [`Only suspended cards can be unblocked; card is ${card.status}`],
        });
      }

      // A physical card blocked before activation still has to be activated.
      const status: CardStatus = card.activated_at ? 'ACTIVE' : 'ISSUED';
      const now = (await getNow(db)).toISOString();
      await db
        .prepare(`UPDATE cards SET status = ?, block_reason = NULL, updated_at = ? WHERE id = ?`)
        .bind(status, now, cardId)
        .run();

      await logCardEvent(db, cardId, 'UNSUSPENDED', null, agentId);
      return requireCard(db, cardId);
    },

    async replaceCard(cardId: string, request: ReplaceCardRequest, agentId?: string) {
      const card = await requireCard(db, cardId);

      if (card.status === 'CLOSED') {
        throw Errors.validationError({ status: ['Card is already closed'] });
      }

      // Make sure of the replacement before giving up the original.
      await assertIssuable(card.account_id);

      const now = (await getNow(db)).toISOString();
      const closed = await db
        .prepare(
          `UPDATE cards SET status = 'CLOSED', block_reason = ?, closed_at = ?, updated_at = ?
           WHERE id = ? AND status != 'CLOSED'`
        )
        .bind(request.reason, now, now, cardId)
        .run();
      if (closed.meta.changes === 0) throw Errors.conflict();

      await logCardEvent(db, cardId, 'REPLACED', request.reason, agentId);

      // The replacement inherits the original's account, product and controls,
      // but always receives a fresh number.
      return issue(
        {
          account_id: card.account_id,
          product: card.product,
          form_factor: request.form_factor ?? card.form_factor,
          network: card.network,
          cardholder_name: card.cardholder_name,
          controls: card.controls,
          validity_months: 36,
          metadata: card.metadata,
        },
        { replacesCardId: cardId },
        agentId
      );
    },

    async updateControls(cardId: string, request: UpdateCardControlsRequest, agentId?: string) {
      const card = await requireCard(db, cardId);
      const merged: CardControls = { ...card.controls, ...request };

      const now = (await getNow(db)).toISOString();
      await db
        .prepare(
          `UPDATE cards SET
            single_transaction_limit = ?, daily_limit = ?, monthly_limit = ?,
            allowed_merchant_categories = ?, blocked_merchant_categories = ?,
            international_allowed = ?, atm_allowed = ?, online_allowed = ?,
            contactless_allowed = ?, updated_at = ?
           WHERE id = ?`
        )
        .bind(
          merged.single_transaction_limit,
          merged.daily_limit,
          merged.monthly_limit,
          JSON.stringify(merged.allowed_merchant_categories),
          JSON.stringify(merged.blocked_merchant_categories),
          merged.international_allowed ? 1 : 0,
          merged.atm_allowed ? 1 : 0,
          merged.online_allowed ? 1 : 0,
          merged.contactless_allowed ? 1 : 0,
          now,
          cardId
        )
        .run();

      await logCardEvent(db, cardId, 'CONTROLS_UPDATED', null, agentId, request);
      return requireCard(db, cardId);
    },

    async checkControls(cardId: string, context: CardAuthorizationContext) {
      const card = await loadCard(db, cardId);
      if (!card) {
        return { approved: false, decline_reason: 'INVALID_CARD' as DeclineReason };
      }

      if (card.status !== 'ACTIVE') {
        return {
          approved: false,
          decline_reason: card.status === 'EXPIRED' ? 'CARD_EXPIRED' : 'INVALID_CARD',
          detail: `Card is ${card.status}`,
        } as CardControlCheck;
      }

      // A card expires at the end of its expiry month.
      const now = await getNow(db);
      const expiryEnd = new Date(Date.UTC(card.expiry_year, card.expiry_month, 1));
      if (now >= expiryEnd) {
        return { approved: false, decline_reason: 'CARD_EXPIRED', detail: 'Card has expired' };
      }

      const controls = card.controls;

      if (context.amount > controls.single_transaction_limit) {
        return {
          approved: false,
          decline_reason: 'LIMIT_EXCEEDED',
          detail: `Exceeds single transaction limit of ${controls.single_transaction_limit}`,
        };
      }

      if (context.international && !controls.international_allowed) {
        return {
          approved: false,
          decline_reason: 'INVALID_CARD',
          detail: 'International transactions are blocked on this card',
        };
      }

      if (context.atm && !controls.atm_allowed) {
        return {
          approved: false,
          decline_reason: 'INVALID_CARD',
          detail: 'ATM transactions are blocked on this card',
        };
      }

      if (context.online && !controls.online_allowed) {
        return {
          approved: false,
          decline_reason: 'INVALID_CARD',
          detail: 'Online transactions are blocked on this card',
        };
      }

      const mcc = context.merchant_category_code;
      if (mcc) {
        if (controls.blocked_merchant_categories.includes(mcc)) {
          return {
            approved: false,
            decline_reason: 'INVALID_CARD',
            detail: `Merchant category ${mcc} is blocked on this card`,
          };
        }
        // An allow-list, when present, is exclusive.
        if (
          controls.allowed_merchant_categories.length > 0 &&
          !controls.allowed_merchant_categories.includes(mcc)
        ) {
          return {
            approved: false,
            decline_reason: 'INVALID_CARD',
            detail: `Merchant category ${mcc} is not in this card's allowed categories`,
          };
        }
      }

      const spend = await this.getSpendSnapshot(cardId);

      if (spend.daily_spent.value + context.amount > controls.daily_limit) {
        return {
          approved: false,
          decline_reason: 'VELOCITY_LIMIT',
          detail: `Would exceed the daily limit of ${controls.daily_limit}`,
        };
      }

      if (spend.monthly_spent.value + context.amount > controls.monthly_limit) {
        return {
          approved: false,
          decline_reason: 'VELOCITY_LIMIT',
          detail: `Would exceed the monthly limit of ${controls.monthly_limit}`,
        };
      }

      return { approved: true };
    },

    spend(cardId: string, amount: number, at: string) {
      const businessDate = toBusinessDate(at);
      const spent = `SELECT COALESCE(SUM(amount_authorized), 0) FROM card_spend WHERE card_id = ? AND business_date`;
      return {
        fits: {
          sql: `EXISTS (SELECT 1 FROM cards WHERE id = ? AND status = 'ACTIVE'
                  AND (${spent} = ?) + ? <= daily_limit
                  AND (${spent} LIKE ?) + ? <= monthly_limit)`,
          params: [
            cardId,
            ...[cardId, businessDate, amount],
            ...[cardId, `${businessDate.slice(0, 7)}%`, amount],
          ],
        },
        record: db
          .prepare(
            `INSERT INTO card_spend (card_id, business_date, amount_authorized, transaction_count)
             VALUES (?, ?, ?, 1)
             ON CONFLICT (card_id, business_date) DO UPDATE SET
               amount_authorized = amount_authorized + excluded.amount_authorized,
               transaction_count = transaction_count + 1`
          )
          .bind(cardId, businessDate, amount),
      };
    },

    async getSpendSnapshot(cardId: string) {
      const card = await requireCard(db, cardId);
      const now = await getNow(db);
      const today = toBusinessDate(now.toISOString());
      const monthPrefix = today.slice(0, 7);

      const [daily, monthly] = await Promise.all([
        db
          .prepare(
            `SELECT COALESCE(SUM(amount_authorized), 0) AS total FROM card_spend
             WHERE card_id = ? AND business_date = ?`
          )
          .bind(cardId, today)
          .first(),
        db
          .prepare(
            `SELECT COALESCE(SUM(amount_authorized), 0) AS total FROM card_spend
             WHERE card_id = ? AND business_date LIKE ?`
          )
          .bind(cardId, `${monthPrefix}%`)
          .first(),
      ]);

      const currency: CurrencyCode = 'FXUSD';

      return {
        card_id: cardId,
        daily_spent: { value: (daily?.total as number) ?? 0, currency },
        monthly_spent: { value: (monthly?.total as number) ?? 0, currency },
        daily_limit: { value: card.controls.daily_limit, currency },
        monthly_limit: { value: card.controls.monthly_limit, currency },
        as_of: now.toISOString(),
      };
    },

    async expireCards(asOf: Date) {
      const year = asOf.getUTCFullYear();
      const month = asOf.getUTCMonth() + 1;

      // A card is expired once the calendar has moved past its expiry month.
      const result = await db
        .prepare(
          `UPDATE cards SET status = 'EXPIRED', block_reason = 'EXPIRED', updated_at = ?
           WHERE status IN ('ACTIVE', 'ISSUED', 'SUSPENDED')
             AND (expiry_year < ? OR (expiry_year = ? AND expiry_month < ?))`
        )
        .bind(asOf.toISOString(), year, year, month)
        .run();

      return result.meta?.changes ?? 0;
    },
  };
}

async function loadCard(db: D1Database, cardId: string): Promise<Card | null> {
  const row = await db.prepare(`SELECT * FROM cards WHERE id = ?`).bind(cardId).first();
  return row ? mapRowToCard(row) : null;
}

async function requireCard(db: D1Database, cardId: string): Promise<Card> {
  const card = await loadCard(db, cardId);
  if (!card) throw Errors.cardNotFound(cardId);
  return card;
}

async function logCardEvent(
  db: D1Database,
  cardId: string,
  eventType: string,
  reason: string | null,
  agentId?: string,
  details?: Record<string, unknown>
): Promise<void> {
  await db
    .prepare(
      `INSERT INTO card_events (id, card_id, event_type, reason, agent_id, details, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?)`
    )
    .bind(
      generateLogId(),
      cardId,
      eventType,
      reason,
      agentId ?? null,
      details ? JSON.stringify(details) : null,
      (await getNow(db)).toISOString()
    )
    .run();
}

function parseCategories(value: unknown): string[] {
  if (!value || typeof value !== 'string') return [];
  try {
    const parsed = JSON.parse(value);
    return Array.isArray(parsed) ? parsed.map(String) : [];
  } catch {
    return [];
  }
}

function mapRowToCard(row: Record<string, unknown>): Card {
  return {
    id: row.id as string,
    account_id: row.account_id as string,
    customer_id: row.customer_id as string,
    network: row.network as Card['network'],
    product: row.product as Card['product'],
    form_factor: row.form_factor as Card['form_factor'],
    status: row.status as CardStatus,
    block_reason: (row.block_reason as CardBlockReason) ?? undefined,
    token: row.token as string,
    bin: row.bin as string,
    last4: row.last4 as string,
    expiry_month: row.expiry_month as number,
    expiry_year: row.expiry_year as number,
    cardholder_name: row.cardholder_name as string,
    pin_set: Boolean(row.pin_hash),
    controls: {
      single_transaction_limit: row.single_transaction_limit as number,
      daily_limit: row.daily_limit as number,
      monthly_limit: row.monthly_limit as number,
      allowed_merchant_categories: parseCategories(row.allowed_merchant_categories),
      blocked_merchant_categories: parseCategories(row.blocked_merchant_categories),
      international_allowed: Boolean(row.international_allowed),
      atm_allowed: Boolean(row.atm_allowed),
      online_allowed: Boolean(row.online_allowed),
      contactless_allowed: Boolean(row.contactless_allowed),
    },
    replaces_card_id: (row.replaces_card_id as string) ?? undefined,
    metadata: row.metadata ? JSON.parse(row.metadata as string) : undefined,
    created_at: row.created_at as string,
    updated_at: row.updated_at as string,
    issued_at: (row.issued_at as string) ?? undefined,
    activated_at: (row.activated_at as string) ?? undefined,
    closed_at: (row.closed_at as string) ?? undefined,
  };
}
