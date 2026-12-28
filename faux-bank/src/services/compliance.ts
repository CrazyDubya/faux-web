import { D1Database } from '@cloudflare/workers-types';
import {
  Dispute,
  DisputeStatus,
  DisputeReason,
  KycVerification,
  KycStatus,
  KycVerificationType,
  OpenDisputeRequest,
  KycVerificationRequest,
  Amount,
} from '../types';
import { generateDisputeId, generateKycId, generateUUID } from '../utils/ids';
import { Errors } from '../utils/errors';
import { getNow } from '../utils/clock';
import { accountScope, AccountScope, CustomerScope } from './account-scope';
import { createLedgerService, PostTransactionRequest } from './ledger';
import { returnable, RETURNABLE_TYPES, withinPayment } from './returns';
import { FX_POSITION_ACCOUNTS, SYSTEM_ACCOUNTS } from './system-accounts';

/**
 * Compliance Service
 *
 * Handles disputes, KYC verification, and compliance-related operations.
 */

export interface ComplianceService {
  // Disputes
  openDispute(request: OpenDisputeRequest, agentId?: string): Promise<{
    dispute_id: string;
    status: DisputeStatus;
    provisional_credit?: Amount;
    respond_by: string;
  }>;
  getDispute(disputeId: string): Promise<Dispute | null>;
  listDisputes(options?: {
    customer_id?: string;
    status?: DisputeStatus;
    scope?: AccountScope;
  }): Promise<DisputeListing[]>;
  submitEvidence(disputeId: string, evidence: Record<string, unknown>): Promise<void>;
  resolveDispute(
    disputeId: string,
    resolution: 'CUSTOMER' | 'MERCHANT',
    notes?: string,
    agentId?: string
  ): Promise<void>;

  // KYC
  submitKycVerification(request: KycVerificationRequest): Promise<{
    verification_id: string;
    status: KycStatus;
  }>;
  getKycVerification(verificationId: string): Promise<KycVerification | null>;
  getKycStatus(customerId: string): Promise<KycStatus>;
  listKycVerifications(options?: {
    customer_id?: string;
    status?: KycStatus;
    scope?: CustomerScope;
  }): Promise<(KycVerification & { customer_name: string })[]>;
  /** Decide a pending verification. A decision is final. */
  reviewKyc(
    verificationId: string,
    approved: boolean,
    notes?: string,
    agentId?: string
  ): Promise<void>;
}

/** A dispute with the payment it is about. */
export interface DisputeListing extends Dispute {
  customer_name: string;
  account_id: string;
  amount: Amount;
}

/** Where the bank's own money for a provisional credit comes from. */
function creditSource(currency: Amount['currency']): string {
  return currency === 'FXUSD' ? SYSTEM_ACCOUNTS.LIQUIDITY : FX_POSITION_ACCOUNTS[currency];
}

export function createComplianceService(db: D1Database): ComplianceService {
  const ledger = createLedgerService(db);

  return {
    async openDispute(request: OpenDisputeRequest, agentId?: string) {
      // Validate transaction exists
      const transaction = await ledger.getTransaction(request.transaction_id);
      if (!transaction) {
        throw Errors.validationError({
          transaction_id: ['Transaction not found'],
        });
      }

      // Check if dispute already exists
      const existing = await db
        .prepare(`SELECT status FROM disputes WHERE transaction_id = ? ORDER BY status LIKE 'RESOLVED%'`)
        .bind(request.transaction_id)
        .first();

      if (existing) {
        throw Errors.validationError({
          transaction_id: [
            String(existing.status).startsWith('RESOLVED')
              ? 'A dispute about this transaction has already been decided'
              : 'An open dispute already exists for this transaction',
          ],
        });
      }

      if (!RETURNABLE_TYPES.includes(transaction.type)) {
        throw Errors.validationError({
          transaction_id: ['Only a payment, transfer or card purchase can be disputed'],
        });
      }
      const amountDisputed = await returnable(db, transaction);
      if (amountDisputed <= 0) {
        throw Errors.validationError({
          transaction_id: ['This payment has already been returned in full'],
        });
      }

      // The dispute belongs to whoever paid.
      const payer = await db
        .prepare(
          `SELECT c.id, c.type, c.id = (SELECT owner_id FROM accounts WHERE id = ?) AS paid_self
           FROM accounts a JOIN customers c ON c.id = a.owner_id WHERE a.id = ?`
        )
        .bind(transaction.credit_account, transaction.debit_account)
        .first();
      if (!payer || payer.type === 'SYSTEM') {
        throw Errors.validationError({
          transaction_id: ['Only a payment from a customer account can be disputed'],
        });
      }

      if (payer.paid_self && transaction.type !== 'CAPTURE') {
        throw Errors.validationError({
          transaction_id: ["A transfer between a customer's own accounts cannot be disputed"],
        });
      }

      const disputeId = generateDisputeId();
      const now = await getNow(db);
      const respondBy = new Date(now.getTime() + 10 * 24 * 60 * 60 * 1000); // 10 days

      // Issue provisional credit for consumer disputes up to F$500 (Reg E simulation)
      const provisionalCredit: Amount | undefined =
        amountDisputed <= 50000
          ? { value: amountDisputed, currency: transaction.amount.currency }
          : undefined;
      const creditId = provisionalCredit ? generateUUID() : null;
      const credits: PostTransactionRequest[] = provisionalCredit
        ? [
            {
              id: creditId!,
              type: 'ADJUSTMENT',
              amount: provisionalCredit,
              debit_account: creditSource(provisionalCredit.currency),
              credit_account: transaction.debit_account,
              reference: `PROVISIONAL-${disputeId}`,
              memo: 'Provisional credit pending dispute resolution',
              agent_id: agentId,
              only_if: withinPayment(transaction, provisionalCredit.value),
            },
          ]
        : [];

      await ledger.postBatch(credits, [
        db
          .prepare(
            `INSERT INTO disputes (
              id, transaction_id, customer_id, reason, description, status,
              provisional_credit_amount, provisional_credit_transaction_id,
              respond_by, created_at, updated_at
            ) SELECT ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?
              WHERE NOT EXISTS (SELECT 1 FROM disputes WHERE transaction_id = ?)`
          )
          .bind(
            disputeId,
            request.transaction_id,
            payer.id as string,
            request.reason,
            request.description || null,
            'OPEN',
            provisionalCredit?.value ?? null,
            creditId,
            respondBy.toISOString(),
            now.toISOString(),
            now.toISOString(),
            request.transaction_id
          ),
      ]);
      // Another request opened one first. It holds the credit, if there is one.
      if (!(await this.getDispute(disputeId))) throw Errors.conflict();

      return {
        dispute_id: disputeId,
        status: 'OPEN' as DisputeStatus,
        provisional_credit: provisionalCredit,
        respond_by: respondBy.toISOString(),
      };
    },

    async getDispute(disputeId: string): Promise<Dispute | null> {
      const result = await db
        .prepare(`SELECT * FROM disputes WHERE id = ?`)
        .bind(disputeId)
        .first();

      if (!result) {
        return null;
      }

      return mapRowToDispute(result);
    },

    async listDisputes(options = {}) {
      const scope = options.scope ?? accountScope(null);
      let query = `SELECT d.*, c.name AS customer_name, t.debit_account_id, t.amount, t.currency
                   FROM disputes d
                   JOIN customers c ON c.id = d.customer_id
                   JOIN transactions t ON t.id = d.transaction_id
                   WHERE ${scope.any('t.debit_account_id', 't.credit_account_id')}`;
      const params: unknown[] = [...scope.params(2)];

      if (options.customer_id) {
        query += ` AND d.customer_id = ?`;
        params.push(options.customer_id);
      }

      if (options.status) {
        query += ` AND d.status = ?`;
        params.push(options.status);
      }

      query += ` ORDER BY d.created_at DESC LIMIT 200`;

      const results = await db.prepare(query).bind(...params).all();

      return (results.results || []).map((row) => ({
        ...mapRowToDispute(row),
        customer_name: row.customer_name as string,
        account_id: row.debit_account_id as string,
        amount: { value: row.amount, currency: row.currency } as Amount,
      }));
    },

    async submitEvidence(disputeId: string, evidence: Record<string, unknown>): Promise<void> {
      const dispute = await this.getDispute(disputeId);
      if (!dispute) {
        throw Errors.validationError({
          dispute_id: ['Dispute not found'],
        });
      }

      if (!['OPEN', 'EVIDENCE_NEEDED'].includes(dispute.status)) {
        throw Errors.validationError({
          dispute_id: ['Cannot submit evidence for dispute in current status'],
        });
      }

      const now = (await getNow(db)).toISOString();
      const metadata = {
        ...dispute.metadata,
        evidence: [...(dispute.metadata?.evidence as unknown[] || []), { submitted_at: now, ...evidence }],
      };

      await db
        .prepare(
          `UPDATE disputes SET status = 'UNDER_REVIEW', metadata = ?, updated_at = ? WHERE id = ?`
        )
        .bind(JSON.stringify(metadata), now, disputeId)
        .run();
    },

    async resolveDispute(
      disputeId: string,
      resolution: 'CUSTOMER' | 'MERCHANT',
      notes?: string,
      agentId?: string
    ): Promise<void> {
      const dispute = await this.getDispute(disputeId);
      if (!dispute) {
        throw Errors.validationError({
          dispute_id: ['Dispute not found'],
        });
      }
      if (dispute.status.startsWith('RESOLVED')) {
        throw Errors.validationError({ dispute_id: ['Dispute is already resolved'] });
      }

      const now = (await getNow(db)).toISOString();
      const entries: PostTransactionRequest[] = [];

      // Resolved in the merchant's favor, a provisional credit is taken back,
      // even if the customer has spent it.
      if (resolution === 'MERCHANT' && dispute.provisional_credit_transaction_id) {
        const credit = await ledger.getTransaction(dispute.provisional_credit_transaction_id);
        if (credit) {
          entries.push({
            type: 'ADJUSTMENT',
            amount: credit.amount,
            debit_account: credit.credit_account,
            credit_account: credit.debit_account,
            reference: `REVERSE-PROVISIONAL-${disputeId}`,
            idempotency_key: `system:REVERSE-PROVISIONAL-${disputeId}`,
            memo: 'Provisional credit reversed - dispute resolved in merchant favor',
            only_if: {
              sql: `(SELECT status FROM disputes WHERE id = ?) NOT LIKE 'RESOLVED%'`,
              params: [disputeId],
            },
            parent_transaction_id: credit.id,
            agent_id: agentId,
            allow_overdraft: true,
          });
        }
      }

      const decide = db
        .prepare(
          `UPDATE disputes SET status = ?, resolution = ?, resolved_at = ?, updated_at = ?
           WHERE id = ? AND status NOT LIKE 'RESOLVED%'`
        )
        .bind(
          resolution === 'CUSTOMER' ? 'RESOLVED_CUSTOMER' : 'RESOLVED_MERCHANT',
          notes || `Resolved in ${resolution.toLowerCase()} favor`,
          now,
          now,
          disputeId
        );
      if (entries.length > 0) {
        await ledger.postBatch(entries, [decide]);
      } else if ((await decide.run()).meta.changes === 0) {
        throw Errors.conflict();
      }
    },

    async submitKycVerification(request: KycVerificationRequest) {
      const customer = await db
        .prepare(`SELECT id FROM customers WHERE id = ?`)
        .bind(request.customer_id)
        .first();
      if (!customer) throw Errors.customerNotFound(request.customer_id);

      const verificationId = generateKycId();
      const now = await getNow(db);
      const expiresAt = new Date(now.getTime() + 365 * 24 * 60 * 60 * 1000); // 1 year

      await db
        .prepare(
          `INSERT INTO kyc_verifications (
            id, customer_id, verification_type, status, documents,
            created_at, updated_at, expires_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
        )
        .bind(
          verificationId,
          request.customer_id,
          request.verification_type,
          'PENDING',
          request.documents ? JSON.stringify(request.documents) : null,
          now.toISOString(),
          now.toISOString(),
          expiresAt.toISOString()
        )
        .run();

      // Simulate auto-approval for testing (80% approval rate)
      if (Math.random() < 0.8) {
        setTimeout(() => {
          // Someone may have decided it first; their decision stands.
          this.reviewKyc(verificationId, true, 'Auto-approved by simulation').catch(() => {});
        }, 1000);
      }

      return {
        verification_id: verificationId,
        status: 'PENDING' as KycStatus,
      };
    },

    async getKycVerification(verificationId: string): Promise<KycVerification | null> {
      const result = await db
        .prepare(`SELECT * FROM kyc_verifications WHERE id = ?`)
        .bind(verificationId)
        .first();

      if (!result) {
        return null;
      }

      return mapRowToKycVerification(result);
    },

    async getKycStatus(customerId: string): Promise<KycStatus> {
      // Check for any approved verifications
      const result = await db
        .prepare(
          `SELECT status FROM kyc_verifications
           WHERE customer_id = ? AND status = 'APPROVED' AND expires_at > datetime('now')
           LIMIT 1`
        )
        .bind(customerId)
        .first();

      if (result) {
        return 'APPROVED';
      }

      // Check for pending
      const pending = await db
        .prepare(
          `SELECT status FROM kyc_verifications
           WHERE customer_id = ? AND status = 'PENDING'
           LIMIT 1`
        )
        .bind(customerId)
        .first();

      if (pending) {
        return 'PENDING';
      }

      return 'PENDING'; // Default to pending if no verifications exist
    },

    async listKycVerifications(options = {}) {
      let query = `SELECT k.*, c.name AS customer_name FROM kyc_verifications k
                   JOIN customers c ON c.id = k.customer_id
                   WHERE ${options.scope?.on('k.customer_id') ?? '1'}`;
      const params: unknown[] = [...(options.scope?.params() ?? [])];
      if (options.customer_id) {
        query += ` AND k.customer_id = ?`;
        params.push(options.customer_id);
      }
      if (options.status) {
        query += ` AND k.status = ?`;
        params.push(options.status);
      }
      const result = await db
        .prepare(`${query} ORDER BY k.created_at DESC LIMIT 200`)
        .bind(...params)
        .all();
      return (result.results || []).map((row) => ({
        ...mapRowToKycVerification(row),
        customer_name: row.customer_name as string,
      }));
    },

    async reviewKyc(
      verificationId: string,
      approved: boolean,
      notes?: string,
      agentId?: string
    ): Promise<void> {
      const verification = await this.getKycVerification(verificationId);
      if (!verification) {
        throw Errors.validationError({
          verification_id: ['Verification not found'],
        });
      }

      const now = (await getNow(db)).toISOString();
      const decided = await db
        .prepare(
          `UPDATE kyc_verifications SET status = ?, review_notes = ?, reviewed_by = ?, updated_at = ?
           WHERE id = ? AND status IN ('PENDING', 'MORE_INFO_NEEDED')`
        )
        .bind(approved ? 'APPROVED' : 'REJECTED', notes ?? null, agentId ?? null, now, verificationId)
        .run();
      if (decided.meta.changes === 0) {
        throw Errors.validationError({
          verification_id: [`Verification is already ${verification.status}`],
        });
      }

      if (approved) {
        await db
          .prepare(`UPDATE customers SET kyc_status = 'VERIFIED', kyc_verified_at = ? WHERE id = ?`)
          .bind(now, verification.customer_id)
          .run();
      }
    },
  };
}

/**
 * Map a database row to a Dispute object
 */
function mapRowToDispute(row: Record<string, unknown>): Dispute {
  return {
    id: row.id as string,
    transaction_id: row.transaction_id as string,
    customer_id: row.customer_id as string,
    reason: row.reason as DisputeReason,
    description: row.description as string | undefined,
    status: row.status as DisputeStatus,
    provisional_credit_amount: row.provisional_credit_amount as number | undefined,
    provisional_credit_transaction_id: row.provisional_credit_transaction_id as string | undefined,
    resolution: row.resolution as string | undefined,
    resolved_at: row.resolved_at as string | undefined,
    respond_by: row.respond_by as string,
    metadata: row.metadata ? JSON.parse(row.metadata as string) : undefined,
    created_at: row.created_at as string,
    updated_at: row.updated_at as string,
  };
}

/**
 * Map a database row to a KycVerification object
 */
function mapRowToKycVerification(row: Record<string, unknown>): KycVerification {
  return {
    id: row.id as string,
    customer_id: row.customer_id as string,
    verification_type: row.verification_type as KycVerificationType,
    status: row.status as KycStatus,
    documents: row.documents ? JSON.parse(row.documents as string) : undefined,
    reviewed_by: row.reviewed_by as string | undefined,
    review_notes: row.review_notes as string | undefined,
    created_at: row.created_at as string,
    updated_at: row.updated_at as string,
    expires_at: row.expires_at as string | undefined,
  };
}
