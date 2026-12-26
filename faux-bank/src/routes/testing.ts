import { Hono } from 'hono';
import { zValidator } from '@hono/zod-validator';
import {
  FailureInjectionRequest,
  TimeAdvanceRequest,
  ResetEnvironmentRequest,
} from '../types';
import { generateFailureId } from '../utils/ids';
import { Errors, errorResponse, handleError } from '../utils/errors';
import { getNow } from '../utils/clock';
import { addDays, toBusinessDate } from '../utils/dates';
import { generateDeterministicAccountId } from '../utils/account-id';
import { createMerchantService } from '../services/merchant';
import { createSchedulerService } from '../services/scheduler';
import { ALL_SYSTEM_ACCOUNT_IDS } from '../services/system-accounts';

type Env = {
  DB: D1Database;
  SESSIONS: KVNamespace;
};

/** Longest advance that may also run end-of-day jobs, to bound one request. */
const MAX_JOB_DAYS = 31;

/** Tables cleared by a reset before the rows they reference, children first. */
const DEPENDENT_TABLES = [
  'fx_conversions',
  'fx_quotes',
  'merchant_settlements',
  'statements',
  'interest_accruals',
  'scheduled_job_runs',
  'currency_transaction_reports',
  'suspicious_activity_reports',
  'sanctions_screenings',
  'escrow_analyses',
  'loan_payments',
  'loan_schedule',
  'loans',
  'wire_transfers',
  'ach_transfers',
  'ach_batches',
  'card_events',
  'card_spend',
];

const testing = new Hono<{ Bindings: Env }>();

/**
 * POST /testing/network/inject-failure - Inject network failure
 */
testing.post(
  '/network/inject-failure',
  zValidator('json', FailureInjectionRequest),
  async (c) => {
    try {
      const request = c.req.valid('json');
      const db = c.env.DB;

      const failureId = generateFailureId();
      const now = new Date();
      const expiresAt = new Date(now.getTime() + request.duration_seconds * 1000);

      await db
        .prepare(
          `INSERT INTO failure_injections (
            id, network, failure_type, probability, active, filters, created_at, expires_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
        )
        .bind(
          failureId,
          request.network,
          request.failure_type,
          request.probability,
          1,
          request.filter ? JSON.stringify(request.filter) : null,
          now.toISOString(),
          expiresAt.toISOString()
        )
        .run();

      return c.json({
        failure_id: failureId,
        network: request.network,
        failure_type: request.failure_type,
        probability: request.probability,
        expires_at: expiresAt.toISOString(),
      });
    } catch (error) {
      return errorResponse(c, handleError(error));
    }
  }
);

/**
 * DELETE /testing/network/inject-failure/:failureId - Remove failure injection
 */
testing.delete(
  '/network/inject-failure/:failureId',
  async (c) => {
    try {
      const failureId = c.req.param('failureId');
      const db = c.env.DB;

      await db
        .prepare(`UPDATE failure_injections SET active = 0 WHERE id = ?`)
        .bind(failureId)
        .run();

      return c.json({ success: true });
    } catch (error) {
      return errorResponse(c, handleError(error));
    }
  }
);

/**
 * GET /testing/network/failures - List active failure injections
 */
testing.get(
  '/network/failures',
  async (c) => {
    try {
      const db = c.env.DB;

      const results = await db
        .prepare(
          `SELECT * FROM failure_injections
           WHERE active = 1 AND expires_at > datetime('now')
           ORDER BY created_at DESC`
        )
        .all();

      return c.json({
        failures: (results.results || []).map(row => ({
          id: row.id,
          network: row.network,
          failure_type: row.failure_type,
          probability: row.probability,
          filters: row.filters ? JSON.parse(row.filters as string) : null,
          created_at: row.created_at,
          expires_at: row.expires_at,
        })),
      });
    } catch (error) {
      return errorResponse(c, handleError(error));
    }
  }
);

/**
 * POST /testing/time/advance - Advance simulated time
 */
testing.post(
  '/time/advance',
  zValidator('json', TimeAdvanceRequest),
  async (c) => {
    try {
      const request = c.req.valid('json');
      const db = c.env.DB;

      const current = await db
        .prepare(`SELECT time_offset_seconds FROM simulated_time WHERE id = 1`)
        .first();
      const previousOffset = (current?.time_offset_seconds as number) || 0;
      const previous = await getNow(db);
      const previousTime = previous.toISOString();

      const additionalOffset = request.advance_to
        ? Math.floor((new Date(request.advance_to).getTime() - previous.getTime()) / 1000)
        : parseDuration(request.advance_by!);
      const newTime = new Date(previous.getTime() + additionalOffset * 1000);

      if (request.run_jobs) {
        if (additionalOffset < 0) {
          throw Errors.validationError({ run_jobs: ['Cannot run jobs while moving back in time'] });
        }
        if (additionalOffset > MAX_JOB_DAYS * 86400) {
          throw Errors.validationError({
            run_jobs: [`Advance at most ${MAX_JOB_DAYS} days at a time when running jobs`],
          });
        }
      }

      // Update simulated time. "current_time" must stay quoted: unquoted it is
      // SQLite's built-in wall clock.
      await db
        .prepare(
          `UPDATE simulated_time SET "current_time" = ?, time_offset_seconds = ? WHERE id = 1`
        )
        .bind(newTime.toISOString(), previousOffset + additionalOffset)
        .run();

      // Trigger time-dependent events (in a real system, this would be more sophisticated)
      const events: string[] = [];

      // Expire old authorizations, releasing the funds they hold
      const authorizations = await createMerchantService(db).expireAuthorizations(
        newTime.toISOString()
      );
      if (authorizations.expired > 0) {
        events.push(`Expired ${authorizations.expired} authorization(s)`);
      }

      // Close out each day passed over
      if (request.run_jobs) {
        const scheduler = createSchedulerService(db);
        const today = toBusinessDate(newTime.toISOString());
        for (let day = toBusinessDate(previousTime); day < today; day = addDays(day, 1)) {
          for (const run of await scheduler.runEndOfDay(day)) {
            if (run.records_processed > 0 || run.status === 'FAILED') {
              events.push(`${day} ${run.job_name}: ${run.status}, ${run.records_processed} record(s)`);
            }
          }
        }
      }

      // Expire KYC verifications
      const expiredKyc = await db
        .prepare(
          `UPDATE kyc_verifications SET status = 'EXPIRED'
           WHERE status = 'APPROVED' AND expires_at < ?`
        )
        .bind(newTime.toISOString())
        .run();
      if (expiredKyc.meta.changes > 0) {
        events.push(`Expired ${expiredKyc.meta.changes} KYC verification(s)`);
      }

      // Deactivate expired failure injections
      await db
        .prepare(
          `UPDATE failure_injections SET active = 0 WHERE expires_at < ?`
        )
        .bind(newTime.toISOString())
        .run();

      return c.json({
        previous_time: previousTime,
        current_time: newTime.toISOString(),
        events_triggered: events,
      });
    } catch (error) {
      return errorResponse(c, handleError(error));
    }
  }
);

/**
 * GET /testing/time - Get current simulated time
 */
testing.get(
  '/time',
  async (c) => {
    try {
      const db = c.env.DB;

      const result = await db
        .prepare(`SELECT time_offset_seconds FROM simulated_time WHERE id = 1`)
        .first();

      return c.json({
        current_time: (await getNow(db)).toISOString(),
        time_offset_seconds: result?.time_offset_seconds || 0,
        real_time: new Date().toISOString(),
      });
    } catch (error) {
      return errorResponse(c, handleError(error));
    }
  }
);

/**
 * POST /testing/reset - Reset test environment
 */
testing.post(
  '/reset',
  zValidator('json', ResetEnvironmentRequest.optional()),
  async (c) => {
    try {
      const request: Partial<ResetEnvironmentRequest> = c.req.valid('json') || {};
      const db = c.env.DB;

      const preserveAccounts = request.preserve_accounts || [];
      const preserveAgents = request.preserve_agents ?? true;

      // Build list of accounts to preserve (including system accounts)
      const systemAccounts = [...ALL_SYSTEM_ACCOUNT_IDS];
      const preservedList = preserveAccounts.map(() => '?').join(',');
      const allPreserved = [...systemAccounts, ...preserveAccounts];

      // Clear tables in order (respecting foreign keys)
      const statements = [
        // Clear records that hang off accounts, customers and transactions
        ...DEPENDENT_TABLES.map((table) => db.prepare(`DELETE FROM ${table}`)),

        // Clear audit logs
        db.prepare(`DELETE FROM audit_logs`),

        // Clear rate limits
        db.prepare(`DELETE FROM agent_rate_limits`),

        // Clear disputes
        db.prepare(`DELETE FROM disputes`),

        // Clear KYC verifications
        db.prepare(`DELETE FROM kyc_verifications`),

        // Clear authorizations
        db.prepare(`DELETE FROM authorizations`),
        db.prepare(`DELETE FROM cards`),
        db.prepare(`DELETE FROM beneficial_owners`),
        db.prepare(`DELETE FROM customer_risk_history`),

        // Clear transactions. System accounts are the far side of almost every
        // entry, so only a preserved customer account keeps its history.
        db.prepare(
          `DELETE FROM transactions WHERE
           debit_account_id NOT IN (${preservedList}) AND
           credit_account_id NOT IN (${preservedList})`
        ).bind(...preserveAccounts, ...preserveAccounts),

        // Clear failure injections
        db.prepare(`DELETE FROM failure_injections`),

        // Reset simulated time
        db.prepare(`UPDATE simulated_time SET "current_time" = datetime('now'), time_offset_seconds = 0`),
      ];

      // Clear accounts if not preserving
      if (allPreserved.length > 0) {
        statements.push(
          db.prepare(
            `DELETE FROM accounts WHERE id NOT IN (${allPreserved.map(() => '?').join(',')})`
          ).bind(...allPreserved)
        );
      }

      // Clear agents if not preserving
      if (!preserveAgents) {
        statements.push(db.prepare(`DELETE FROM agents`));
      }

      // Clear non-system customers
      statements.push(
        db.prepare(`DELETE FROM customers WHERE type NOT IN ('SYSTEM')
           AND id NOT IN (SELECT owner_id FROM accounts)`)
      );

      await db.batch(statements);

      // Reset system account balances
      await db
        .prepare(
          `UPDATE accounts SET balance_available = 0, balance_ledger = 0,
             balance_pending = 0, balance_held = 0
           WHERE owner_id IN ('SYSTEM', 'EXTERNAL')`
        )
        .run();
      await db
        .prepare(
          `UPDATE accounts SET
           balance_available = 100000000000,
           balance_ledger = 100000000000,
           balance_pending = 0,
           balance_held = 0
           WHERE id = 'CH-COMM-SEEDBANK-AA'`
        )
        .run();

      // Seed scenario if requested
      if (request.seed_scenario) {
        await seedScenario(db, request.seed_scenario);
      }

      return c.json({
        success: true,
        preserved_accounts: allPreserved,
        preserved_agents: preserveAgents,
        seed_scenario: request.seed_scenario || 'MINIMAL',
      });
    } catch (error) {
      return errorResponse(c, handleError(error));
    }
  }
);

/**
 * Parse an ISO 8601 duration string (simplified)
 * Supports: P1D, P7D, P30D, PT1H, PT30M, etc.
 */
function parseDuration(duration: string): number {
  const regex = /P(?:(\d+)D)?(?:T(?:(\d+)H)?(?:(\d+)M)?(?:(\d+)S)?)?/;
  const match = duration.match(regex);

  if (!match) {
    throw Errors.validationError({
      advance_by: ['Invalid duration format. Use ISO 8601 duration (e.g., P1D, PT1H, P7D)'],
    });
  }

  const days = parseInt(match[1] || '0', 10);
  const hours = parseInt(match[2] || '0', 10);
  const minutes = parseInt(match[3] || '0', 10);
  const seconds = parseInt(match[4] || '0', 10);

  return days * 86400 + hours * 3600 + minutes * 60 + seconds;
}

/**
 * Seed test scenarios
 */
async function seedScenario(db: D1Database, scenario: string): Promise<void> {
  const now = new Date().toISOString();

  if (scenario === 'RETAIL_DEMO' || scenario === 'FULL') {
    // Create demo retail customer
    await db
      .prepare(
        `INSERT OR IGNORE INTO customers (id, type, name, status, kyc_status, cip_status, created_at, updated_at)
         VALUES ('CUST-DEMO-RETAIL', 'INDIVIDUAL', 'Demo Retail Customer', 'ACTIVE', 'VERIFIED', 'VERIFIED', ?, ?)`
      )
      .bind(now, now)
      .run();

    // Create demo retail accounts
    await db.batch([
      db.prepare(
        `INSERT OR IGNORE INTO accounts (
          id, type, segment, owner_id, name, status, currency,
          balance_available, balance_ledger, overdraft_limit,
          created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      ).bind(
        generateDeterministicAccountId('CH', 'RETL', 'DEMOUSER'),
        'CH',
        'RETL',
        'CUST-DEMO-RETAIL',
        'Demo Checking',
        'ACTIVE',
        'FXUSD',
        500000, // F$5,000
        500000,
        50000, // F$500 overdraft
        now,
        now
      ),
      db.prepare(
        `INSERT OR IGNORE INTO accounts (
          id, type, segment, owner_id, name, status, currency,
          balance_available, balance_ledger,
          created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      ).bind(
        generateDeterministicAccountId('SV', 'RETL', 'DEMOUSER'),
        'SV',
        'RETL',
        'CUST-DEMO-RETAIL',
        'Demo Savings',
        'ACTIVE',
        'FXUSD',
        1000000, // F$10,000
        1000000,
        now,
        now
      ),
    ]);
  }

  if (scenario === 'COMMERCIAL_DEMO' || scenario === 'FULL') {
    // Create demo merchant
    await db
      .prepare(
        `INSERT OR IGNORE INTO customers (id, type, name, status, kyc_status, cip_status, created_at, updated_at)
         VALUES ('CUST-DEMO-MERCHANT', 'BUSINESS', 'Demo Merchant', 'ACTIVE', 'VERIFIED', 'VERIFIED', ?, ?)`
      )
      .bind(now, now)
      .run();

    // Create demo merchant accounts
    await db.batch([
      db.prepare(
        `INSERT OR IGNORE INTO accounts (
          id, type, segment, owner_id, name, status, currency,
          balance_available, balance_ledger,
          created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      ).bind(
        generateDeterministicAccountId('MC', 'COMM', 'DEMOMERC'),
        'MC',
        'COMM',
        'CUST-DEMO-MERCHANT',
        'Demo Merchant Account',
        'ACTIVE',
        'FXUSD',
        100000, // F$1,000
        100000,
        now,
        now
      ),
      db.prepare(
        `INSERT OR IGNORE INTO accounts (
          id, type, segment, owner_id, name, status, currency,
          balance_available, balance_ledger,
          created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      ).bind(
        generateDeterministicAccountId('CH', 'COMM', 'DEMOMERC'),
        'CH',
        'COMM',
        'CUST-DEMO-MERCHANT',
        'Demo Operating Account',
        'ACTIVE',
        'FXUSD',
        5000000, // F$50,000
        5000000,
        now,
        now
      ),
    ]);
  }
}

export { testing };
