import { D1Database } from '@cloudflare/workers-types';
import {
  Authorization,
  AuthorizationStatus,
  DeclineReason,
  CardAuthorizationRequest,
  CaptureRequest,
  RefundRequest,
  Amount,
  Transaction,
  formatAmount,
} from '../types';
import { generateAuthorizationId, generateUUID } from '../utils/ids';
import { Errors } from '../utils/errors';
import { isValidAccountId } from '../utils/account-id';
import { getNow } from '../utils/clock';
import { toBusinessDate } from '../utils/dates';
import {
  canCover,
  createLedgerService,
  guardedAmount,
  isGuardFailure,
} from './ledger';
import { returnable, RETURNABLE_TYPES, withinPayment } from './returns';
import { accountScope, AccountScope } from './account-scope';
import { applyCursor, encodeCursor } from '../utils/cursor';
import { createCardService } from './cards';
import { createCustomerService } from './customers';
import { checkFailureInjection } from './failure-injection';

/**
 * Merchant Service
 *
 * Handles card authorizations, captures, refunds, and voids.
 */

export interface MerchantService {
  authorize(
    request: CardAuthorizationRequest,
    agentId?: string
  ): Promise<{
    authorization_id: string;
    status: AuthorizationStatus;
    decline_reason?: DeclineReason;
    amount_authorized: Amount;
    expires_at: string;
  }>;

  capture(
    request: CaptureRequest,
    agentId?: string
  ): Promise<{
    transaction_id: string;
    amount_captured: Amount;
    settles_at: string;
  }>;

  refund(
    request: RefundRequest,
    agentId?: string
  ): Promise<Transaction>;

  void(authorizationId: string): Promise<void>;

  /** Expire stale authorizations and release the funds they hold. */
  expireAuthorizations(asOf: string): Promise<{ expired: number; released: number }>;

  getAuthorization(authorizationId: string): Promise<Authorization | null>;
  listAuthorizations(options?: ListAuthorizationsOptions): Promise<{
    authorizations: AuthorizationListing[];
    total: number;
    next_cursor?: string;
  }>;

  simulateChargeback(
    transactionId: string,
    reasonCode: string,
    amount?: Amount,
    agentId?: string
  ): Promise<{
    chargeback_id: string;
    status: string;
    respond_by: string;
  }>;
}

export interface AuthorizationListing extends Authorization {
  merchant_name?: string;
  merchant_category_code?: string;
}

export interface ListAuthorizationsOptions {
  status?: AuthorizationStatus;
  q?: string;
  limit?: number;
  cursor?: string;
  scope?: AccountScope;
}

export interface MerchantServiceOptions {
  /** Accept CARD-{account ID} as a card. It skips every card control. */
  testCards?: boolean;
}

export function createMerchantService(
  db: D1Database,
  { testCards = false }: MerchantServiceOptions = {}
): MerchantService {
  const ledger = createLedgerService(db);
  const cards = createCardService(db);
  const customers = createCustomerService(db);

  /** Close an authorization and return its uncaptured hold to the customer. */
  async function releaseHold(
    authorization: Authorization,
    status: 'VOIDED' | 'EXPIRED'
  ): Promise<number> {
    const remaining = authorization.amount.value - authorization.amount_captured;
    const now = (await getNow(db)).toISOString();

    // Every statement depends on the authorization being as it was read, so a
    // hold and the card limit it used can only be given back once.
    const unchanged = `EXISTS (SELECT 1 FROM authorizations
             WHERE id = ? AND status = 'APPROVED' AND amount_captured = ?)`;
    const card = await cards.getCardByToken(authorization.card_token);
    const [, , closed] = await db.batch([
      db.prepare(
        `UPDATE accounts SET
          balance_available = balance_available + ?,
          balance_held = balance_held - ?,
          updated_at = ?
         WHERE id = ? AND ${unchanged}`
      ).bind(
        remaining,
        remaining,
        now,
        authorization.customer_account_id,
        authorization.id,
        authorization.amount_captured
      ),
      db.prepare(
        `UPDATE card_spend SET amount_authorized = MAX(0, amount_authorized - ?)
         WHERE card_id = ? AND business_date = ? AND ${unchanged}`
      ).bind(
        remaining,
        card?.id ?? null,
        toBusinessDate(authorization.created_at),
        authorization.id,
        authorization.amount_captured
      ),
      db.prepare(
        `UPDATE authorizations SET status = ?
         WHERE id = ? AND status = 'APPROVED' AND amount_captured = ?`
      ).bind(status, authorization.id, authorization.amount_captured),
    ]);
    if (closed.meta.changes === 0) throw Errors.conflict();
    return remaining;
  }

  return {
    async authorize(
      request: CardAuthorizationRequest,
      _agentId?: string
    ) {
      // Validate merchant account
      if (!isValidAccountId(request.merchant_account)) {
        throw Errors.invalidAccountFormat(request.merchant_account);
      }

      const merchantAccount = await ledger.getAccount(request.merchant_account);
      if (!merchantAccount) {
        throw Errors.accountNotFound(request.merchant_account);
      }

      if (merchantAccount.type !== 'MC') {
        throw Errors.validationError({
          merchant_account: ['Must be a merchant account (MC type)'],
        });
      }

      if (merchantAccount.status === 'FROZEN') throw Errors.accountFrozen(merchantAccount.id);
      if (merchantAccount.status === 'CLOSED') throw Errors.accountClosed(merchantAccount.id);
      if (request.amount.value <= 0) throw Errors.invalidAmount('Amount must be positive');

      // Captures credit the merchant directly, so there is no conversion step
      if (request.amount.currency !== merchantAccount.currency) {
        throw Errors.currencyMismatch(merchantAccount.currency, request.amount.currency);
      }

      // Look up customer account from card token
      const resolved = await resolveCardToken(db, request.card_token, testCards);
      const customerAccountId = resolved?.accountId;
      if (!resolved || !customerAccountId) {
        return {
          authorization_id: generateAuthorizationId(),
          status: 'DECLINED' as AuthorizationStatus,
          decline_reason: 'INVALID_CARD' as DeclineReason,
          amount_authorized: { value: 0, currency: request.amount.currency },
          expires_at: new Date().toISOString(),
        };
      }

      const customerAccount = await ledger.getAccount(customerAccountId);
      if (!customerAccount) {
        return {
          authorization_id: generateAuthorizationId(),
          status: 'DECLINED' as AuthorizationStatus,
          decline_reason: 'INVALID_CARD' as DeclineReason,
          amount_authorized: { value: 0, currency: request.amount.currency },
          expires_at: new Date().toISOString(),
        };
      }

      // Check account status
      if (
        customerAccount.status === 'FROZEN' ||
        (await customers.isBarred(customerAccount.owner_id))
      ) {
        return {
          authorization_id: generateAuthorizationId(),
          status: 'DECLINED' as AuthorizationStatus,
          decline_reason: 'FRAUD_SUSPECTED' as DeclineReason,
          amount_authorized: { value: 0, currency: request.amount.currency },
          expires_at: new Date().toISOString(),
        };
      }

      if (customerAccount.status !== 'ACTIVE') {
        return {
          authorization_id: generateAuthorizationId(),
          status: 'DECLINED' as AuthorizationStatus,
          decline_reason: 'INVALID_CARD' as DeclineReason,
          amount_authorized: { value: 0, currency: request.amount.currency },
          expires_at: new Date().toISOString(),
        };
      }

      // Check available funds
      const availableFunds =
        customerAccount.balances.available.value + customerAccount.overdraft_limit;

      if (request.amount.value > availableFunds) {
        return {
          authorization_id: generateAuthorizationId(),
          status: 'DECLINED' as AuthorizationStatus,
          decline_reason: 'INSUFFICIENT_FUNDS' as DeclineReason,
          amount_authorized: { value: 0, currency: request.amount.currency },
          expires_at: new Date().toISOString(),
        };
      }

      // Check daily limits
      if (request.amount.value > customerAccount.daily_transfer_limit) {
        return {
          authorization_id: generateAuthorizationId(),
          status: 'DECLINED' as AuthorizationStatus,
          decline_reason: 'LIMIT_EXCEEDED' as DeclineReason,
          amount_authorized: { value: 0, currency: request.amount.currency },
          expires_at: new Date().toISOString(),
        };
      }

      if (request.amount.currency !== customerAccount.currency) {
        throw Errors.currencyMismatch(customerAccount.currency, request.amount.currency);
      }

      // An issued card adds its own status, expiry and spend controls
      const context = {
        amount: request.amount.value,
        merchant_category_code: request.merchant_category_code,
        international: request.international,
        atm: request.channel === 'ATM',
        online: request.channel === 'ONLINE',
      };
      if (resolved.cardId) {
        const control = await cards.checkControls(resolved.cardId, context);
        if (!control.approved) {
          return {
            authorization_id: generateAuthorizationId(),
            status: 'DECLINED' as AuthorizationStatus,
            decline_reason: control.decline_reason,
            amount_authorized: { value: 0, currency: request.amount.currency },
            expires_at: new Date().toISOString(),
          };
        }
      }

      // Check for failure injection (testing)
      const shouldFail = await checkFailureInjection(db, 'FAUXVISA', request.amount.value);
      if (shouldFail) {
        return {
          authorization_id: generateAuthorizationId(),
          status: 'DECLINED' as AuthorizationStatus,
          decline_reason: FAILURE_DECLINE_REASONS[shouldFail] ?? 'INSUFFICIENT_FUNDS',
          amount_authorized: { value: 0, currency: request.amount.currency },
          expires_at: new Date().toISOString(),
        };
      }

      // Create authorization
      const authorizationId = generateAuthorizationId();
      const now = await getNow(db);
      const expiresAt = new Date(now.getTime() + 7 * 24 * 60 * 60 * 1000); // 7 days

      const spend = resolved.cardId
        ? cards.spend(resolved.cardId, request.amount.value, now.toISOString())
        : null;
      const hold = guardedAmount(request.amount.value, [
        canCover(customerAccountId, request.amount.value),
        ...(spend ? [spend.fits] : []),
      ]);

      // Place hold on customer account
      const placed = await db.batch([
        db.prepare(
          `INSERT INTO authorizations (
            id, merchant_account_id, card_token, customer_account_id,
            amount, currency, status, order_reference, capture_mode,
            metadata, created_at, expires_at, card_id, merchant_category_code
          ) VALUES (?, ?, ?, ?, ${hold.sql}, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
        ).bind(
          authorizationId,
          request.merchant_account,
          request.card_token,
          customerAccountId,
          ...hold.params,
          request.amount.currency,
          'APPROVED',
          request.order_reference || null,
          request.capture_mode,
          request.metadata ? JSON.stringify(request.metadata) : null,
          now.toISOString(),
          expiresAt.toISOString(),
          resolved.cardId ?? null,
          request.merchant_category_code ?? null
        ),

        // Place hold on customer account
        db.prepare(
          `UPDATE accounts SET
            balance_available = balance_available - ?,
            balance_held = balance_held + ?,
            updated_at = ?
           WHERE id = ?`
        ).bind(request.amount.value, request.amount.value, now.toISOString(), customerAccountId),
        ...(spend ? [spend.record] : []),
      ]).catch((error) => {
        // Another request took the money, or the card's limit, between the check above and here.
        if (isGuardFailure(error)) return null;
        throw error;
      });
      if (!placed) {
        const control = resolved.cardId
          ? await cards.checkControls(resolved.cardId, context)
          : null;
        return {
          authorization_id: authorizationId,
          status: 'DECLINED' as AuthorizationStatus,
          decline_reason: control?.decline_reason ?? ('INSUFFICIENT_FUNDS' as DeclineReason),
          amount_authorized: { value: 0, currency: request.amount.currency },
          expires_at: now.toISOString(),
        };
      }

      return {
        authorization_id: authorizationId,
        status: 'APPROVED' as AuthorizationStatus,
        amount_authorized: request.amount,
        expires_at: expiresAt.toISOString(),
      };
    },

    async capture(request: CaptureRequest, agentId?: string) {
      const authorization = await this.getAuthorization(request.authorization_id);

      if (!authorization) {
        throw Errors.validationError({
          authorization_id: ['Authorization not found'],
        });
      }

      if (authorization.status !== 'APPROVED') {
        throw Errors.validationError({
          authorization_id: [`Cannot capture authorization in ${authorization.status} status`],
        });
      }

      // Check if expired
      if (new Date(authorization.expires_at) < (await getNow(db))) {
        throw Errors.validationError({
          authorization_id: ['Authorization has expired'],
        });
      }

      // Determine capture amount
      const captureAmount = requestedAmount(
        request.amount,
        authorization.amount.currency,
        authorization.amount.value - authorization.amount_captured
      );

      if (captureAmount > authorization.amount.value - authorization.amount_captured) {
        throw Errors.validationError({
          amount: ['Capture amount exceeds remaining authorized amount'],
        });
      }

      const merchantAccount = await ledger.getAccount(authorization.merchant_account_id);
      if (merchantAccount?.status === 'FROZEN') throw Errors.accountFrozen(merchantAccount.id);
      if (merchantAccount?.status === 'CLOSED') throw Errors.accountClosed(merchantAccount.id);

      const now = await getNow(db);
      const settlesAt = new Date(now.getTime() + 24 * 60 * 60 * 1000); // T+1

      // Create transaction and update balances
      const transactionId = generateUUID();
      const captured = guardedAmount(captureAmount, [
        {
          sql: `EXISTS (SELECT 1 FROM authorizations
                  WHERE id = ? AND status = 'APPROVED' AND amount_captured = ?)`,
          params: [authorization.id, authorization.amount_captured],
        },
        {
          sql: `(SELECT status FROM accounts WHERE id = ?) NOT IN ('FROZEN', 'CLOSED')`,
          params: [authorization.merchant_account_id],
        },
      ]);

      await db.batch([
        // Create transaction record
        db.prepare(
          `INSERT INTO transactions (
            id, type, status, debit_account_id, credit_account_id,
            amount, currency, reference, agent_id, created_at, posted_at
          ) VALUES (?, ?, ?, ?, ?, ${captured.sql}, ?, ?, ?, ?, ?)`
        ).bind(
          transactionId,
          'CAPTURE',
          'POSTED',
          authorization.customer_account_id,
          authorization.merchant_account_id,
          ...captured.params,
          authorization.amount.currency,
          authorization.order_reference || null,
          agentId || null,
          now.toISOString(),
          now.toISOString()
        ),

        // Update authorization
        db.prepare(
          `UPDATE authorizations SET
            status = ?,
            amount_captured = amount_captured + ?,
            captured_at = ?,
            transaction_id = ?
           WHERE id = ?`
        ).bind(
          authorization.amount_captured + captureAmount >= authorization.amount.value ? 'CAPTURED' : 'APPROVED',
          captureAmount,
          now.toISOString(),
          transactionId,
          request.authorization_id
        ),

        // Update customer account: release hold, debit ledger
        db.prepare(
          `UPDATE accounts SET
            balance_held = balance_held - ?,
            balance_ledger = balance_ledger - ?,
            updated_at = ?
           WHERE id = ?`
        ).bind(captureAmount, captureAmount, now.toISOString(), authorization.customer_account_id),

        // Credit merchant account
        db.prepare(
          `UPDATE accounts SET
            balance_available = balance_available + ?,
            balance_ledger = balance_ledger + ?,
            updated_at = ?
           WHERE id = ?`
        ).bind(captureAmount, captureAmount, now.toISOString(), authorization.merchant_account_id),
      ]).catch((error) => {
        throw isGuardFailure(error) ? Errors.conflict() : error;
      });

      return {
        transaction_id: transactionId,
        amount_captured: { value: captureAmount, currency: authorization.amount.currency },
        settles_at: settlesAt.toISOString(),
      };
    },

    async refund(request: RefundRequest, agentId?: string) {
      // Get original transaction
      const originalTransaction = await ledger.getTransaction(request.original_transaction_id);
      if (!originalTransaction) {
        throw Errors.validationError({
          original_transaction_id: ['Transaction not found'],
        });
      }

      if (!RETURNABLE_TYPES.includes(originalTransaction.type)) {
        throw Errors.validationError({
          original_transaction_id: ['Cannot refund this transaction type'],
        });
      }

      // Determine refund amount
      const remaining = await returnable(db, originalTransaction);
      const refundAmount =
        remaining > 0
          ? requestedAmount(request.amount, originalTransaction.amount.currency, remaining)
          : 0;

      if (remaining <= 0 || refundAmount > remaining) {
        throw Errors.validationError({
          amount: [`Refund exceeds the ${formatAmount({ value: remaining, currency: originalTransaction.amount.currency }).display} not yet returned to the payer`],
        });
      }

      // Process refund (reverse the original: credit original debit, debit original credit)
      const refundTransaction = await ledger.postTransaction({
        type: 'REFUND',
        amount: { value: refundAmount, currency: originalTransaction.amount.currency },
        debit_account: originalTransaction.credit_account, // Merchant
        credit_account: originalTransaction.debit_account, // Customer
        reference: `REFUND-${request.original_transaction_id}`,
        memo: request.reason || 'Refund',
        only_if: withinPayment(originalTransaction, refundAmount),
        parent_transaction_id: request.original_transaction_id,
        agent_id: agentId,
      });

      return refundTransaction;
    },

    async void(authorizationId: string) {
      const authorization = await this.getAuthorization(authorizationId);

      if (!authorization) {
        throw Errors.validationError({
          authorization_id: ['Authorization not found'],
        });
      }

      if (authorization.status !== 'APPROVED') {
        throw Errors.validationError({
          authorization_id: [`Cannot void authorization in ${authorization.status} status`],
        });
      }

      await releaseHold(authorization, 'VOIDED');
    },

    async expireAuthorizations(asOf: string) {
      const result = await db
        .prepare(`SELECT * FROM authorizations WHERE status = 'APPROVED' AND expires_at < ?`)
        .bind(asOf)
        .all();

      let released = 0;
      const authorizations = (result.results || []).map(mapRowToAuthorization);
      for (const authorization of authorizations) {
        released += await releaseHold(authorization, 'EXPIRED');
      }
      return { expired: authorizations.length, released };
    },

    async getAuthorization(authorizationId: string): Promise<Authorization | null> {
      const result = await db
        .prepare(`SELECT * FROM authorizations WHERE id = ?`)
        .bind(authorizationId)
        .first();

      if (!result) {
        return null;
      }

      return mapRowToAuthorization(result);
    },

    async listAuthorizations(options = {}) {
      const limit = Math.min(options.limit ?? 50, 200);
      const scope = options.scope ?? accountScope(null);
      let where = `WHERE ${scope.any('merchant_account_id', 'customer_account_id')}`;
      const params: unknown[] = [...scope.params(2)];
      if (options.status) {
        where += ` AND status = ?`;
        params.push(options.status);
      }
      if (options.q) {
        where += ` AND (instr(lower(id), lower(?)) OR instr(lower(merchant_name), lower(?)))`;
        params.push(options.q, options.q);
      }
      const from = `(SELECT z.*, m.name AS merchant_name FROM authorizations z
                     JOIN accounts a ON a.id = z.merchant_account_id
                     JOIN customers m ON m.id = a.owner_id)`;

      const count = await db.prepare(`SELECT COUNT(*) AS n FROM ${from} ${where}`).bind(...params).first();
      let query = `SELECT * FROM ${from} ${where}`;
      if (options.cursor) query = applyCursor(query, params, options.cursor);
      const result = await db
        .prepare(`${query} ORDER BY created_at DESC, id DESC LIMIT ?`)
        .bind(...params, limit + 1)
        .all();

      const authorizations = (result.results || []).map((row) => ({
        ...mapRowToAuthorization(row),
        merchant_name: (row.merchant_name as string) ?? undefined,
        merchant_category_code: (row.merchant_category_code as string) ?? undefined,
      }));
      const more = authorizations.length > limit;
      if (more) authorizations.pop();
      return {
        authorizations,
        total: count!.n as number,
        next_cursor: more ? encodeCursor(authorizations[authorizations.length - 1]) : undefined,
      };
    },

    async simulateChargeback(
      transactionId: string,
      reasonCode: string,
      amount?: Amount,
      agentId?: string
    ) {
      const transaction = await ledger.getTransaction(transactionId);
      if (!transaction) {
        throw Errors.validationError({
          transaction_id: ['Transaction not found'],
        });
      }

      if (!RETURNABLE_TYPES.includes(transaction.type)) {
        throw Errors.validationError({
          transaction_id: ['Cannot charge back this transaction type'],
        });
      }

      const remaining = await returnable(db, transaction);
      const chargebackAmount = requestedAmount(
        amount,
        transaction.amount.currency,
        transaction.amount.value
      );
      if (chargebackAmount > remaining) {
        throw Errors.validationError({
          amount: [`Chargeback exceeds the ${formatAmount({ value: remaining, currency: transaction.amount.currency }).display} not yet returned to the payer`],
        });
      }
      const chargebackId = generateAuthorizationId().replace('AUTH', 'CHB');
      const now = await getNow(db);
      const respondBy = new Date(now.getTime() + 10 * 24 * 60 * 60 * 1000); // 10 days

      const customerAccount = await ledger.getAccount(transaction.debit_account);
      if (!customerAccount) {
        throw Errors.accountNotFound(transaction.debit_account);
      }

      // Debit merchant, credit customer (provisional), and record the dispute.
      // The dispute names the entry, so that it is reversed if the merchant wins.
      const chargebackTransactionId = generateUUID();
      await ledger.postBatch(
        [
          {
            id: chargebackTransactionId,
            type: 'CHARGEBACK',
            amount: { value: chargebackAmount, currency: transaction.amount.currency },
            debit_account: transaction.credit_account, // Merchant
            credit_account: transaction.debit_account, // Customer
            reference: `CHARGEBACK-${transactionId}`,
            memo: `Chargeback: ${reasonCode}`,
            parent_transaction_id: transactionId,
            agent_id: agentId,
            only_if: withinPayment(transaction, chargebackAmount),
          },
        ],
        [
          db
            .prepare(
              `INSERT INTO disputes (
                id, transaction_id, customer_id, reason, status,
                provisional_credit_amount, provisional_credit_transaction_id,
                respond_by, created_at, updated_at
              ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
            )
            .bind(
              chargebackId,
              transactionId,
              customerAccount.owner_id,
              reasonCode,
              'OPEN',
              chargebackAmount,
              chargebackTransactionId,
              respondBy.toISOString(),
              now.toISOString(),
              now.toISOString()
            ),
        ]
      );

      return {
        chargeback_id: chargebackId,
        status: 'OPEN',
        respond_by: respondBy.toISOString(),
      };
    },
  };
}

/** The amount asked for, or everything left when none is given. */
function requestedAmount(amount: Amount | undefined, currency: string, remaining: number): number {
  if (!amount) return remaining;
  if (amount.currency !== currency) throw Errors.currencyMismatch(currency, amount.currency);
  if (amount.value <= 0) throw Errors.invalidAmount('Amount must be positive');
  return amount.value;
}

/**
 * Resolve a card token to an account ID
 * In a real system, this would involve secure token vault lookup
 */
async function resolveCardToken(
  db: D1Database,
  cardToken: string,
  testCards: boolean
): Promise<{ accountId: string; cardId?: string } | null> {
  const card = await createCardService(db).getCardByToken(cardToken);
  if (card) return { accountId: card.account_id, cardId: card.id };

  // Development shorthand: CARD-{account_id} charges the account directly, with no
  // issued card behind it (format: CARD-XX-RETL-XXXXXXXX-XX)
  if (testCards && cardToken.startsWith('CARD-') && cardToken.includes('-RETL-')) {
    return { accountId: cardToken.substring(5) };
  }

  return null;
}

/** How each injected failure surfaces to a merchant. */
const FAILURE_DECLINE_REASONS: Record<string, DeclineReason> = {
  DECLINED: 'INSUFFICIENT_FUNDS',
};

/**
 * Map a database row to an Authorization object
 */
function mapRowToAuthorization(row: Record<string, unknown>): Authorization {
  return {
    id: row.id as string,
    merchant_account_id: row.merchant_account_id as string,
    card_token: row.card_token as string,
    customer_account_id: row.customer_account_id as string,
    amount: {
      value: row.amount as number,
      currency: (row.currency as string) || 'FXUSD',
    } as Amount,
    status: row.status as AuthorizationStatus,
    decline_reason: row.decline_reason as DeclineReason | undefined,
    order_reference: row.order_reference as string | undefined,
    capture_mode: (row.capture_mode as 'MANUAL' | 'AUTOMATIC') || 'MANUAL',
    amount_captured: row.amount_captured as number,
    metadata: row.metadata ? JSON.parse(row.metadata as string) : undefined,
    created_at: row.created_at as string,
    expires_at: row.expires_at as string,
    captured_at: row.captured_at as string | undefined,
    transaction_id: row.transaction_id as string | undefined,
  };
}
