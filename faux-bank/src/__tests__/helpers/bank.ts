import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { D1Database } from '@cloudflare/workers-types';
import { expect } from 'vitest';

/**
 * Integration harness: the real app and real migrations over in-memory SQLite,
 * with foreign keys enforced as they are on D1.
 */

// Loaded this way because Vite does not recognise node:sqlite as a builtin.
const { DatabaseSync } = process.getBuiltinModule('node:sqlite');

const MIGRATIONS = join(__dirname, '../../../migrations');

/**
 * D1 is across a network, so simultaneous requests interleave at every query.
 * Without a pause here they would run one after another and hide races.
 */
const roundTrip = () => new Promise((resolve) => setImmediate(resolve));

export function createTestDb() {
  const sqlite = new DatabaseSync(':memory:');
  for (const file of readdirSync(MIGRATIONS).sort()) {
    sqlite.exec(`BEGIN; ${readFileSync(join(MIGRATIONS, file), 'utf8')}; COMMIT;`);
  }
  sqlite.exec('PRAGMA foreign_keys = ON');

  const prepare = (sql: string, params: unknown[] = []) => {
    const execute = () => {
      const result = sqlite.prepare(sql).run(...(params as string[]));
      return { success: true, results: [], meta: { changes: Number(result.changes) } };
    };
    return {
      bind: (...args: unknown[]) => {
        if (args.includes(undefined)) throw new Error('D1_TYPE_ERROR: undefined not supported');
        return prepare(sql, args);
      },
      first: async () => {
        await roundTrip();
        return sqlite.prepare(sql).get(...(params as string[])) ?? null;
      },
      all: async () => {
        await roundTrip();
        return { success: true, results: sqlite.prepare(sql).all(...(params as string[])) };
      },
      run: async () => {
        await roundTrip();
        return execute();
      },
      execute,
    };
  };

  const db = {
    prepare: (sql: string) => prepare(sql),
    batch: async (statements: ReturnType<typeof prepare>[]) => {
      await roundTrip();
      sqlite.exec('BEGIN');
      try {
        const results = statements.map((statement) => statement.execute());
        sqlite.exec('COMMIT');
        return results;
      } catch (error) {
        sqlite.exec('ROLLBACK');
        throw error;
      }
    },
  };
  return db as unknown as D1Database;
}

/* eslint-disable @typescript-eslint/no-explicit-any */
type Json = any;

export async function createBank(app: { fetch: (...args: any[]) => any }) {
  const db = createTestDb();
  const kv = new Map<string, string>();
  const env = {
    DB: db,
    ENVIRONMENT: 'development',
    SESSIONS: {
      get: async (key: string) => (kv.has(key) ? JSON.parse(kv.get(key)!) : null),
      put: async (key: string, value: string) => void kv.set(key, value),
    },
  };

  let token = '';
  /** Call the API and assert the status, returning the parsed body. */
  async function call(method: string, path: string, body?: unknown, status = 200): Promise<Json> {
    const response: Response = await app.fetch(
      new Request(`http://bank/v1${path}`, {
        method,
        headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
        body: body === undefined ? undefined : JSON.stringify(body),
      }),
      env
    );
    const json = await response.json();
    expect(response.status, `${method} ${path}: ${JSON.stringify(json)}`).toBe(status);
    return json;
  }

  async function register(id: string, type: string, capabilities: string[]) {
    const result = await call(
      'POST',
      '/agents/register',
      {
        agent_id: id,
        agent_type: type,
        capabilities_requested: capabilities,
        rate_limits: { requests_per_minute: 10_000, transactions_per_minute: 1000, amount_per_day: 100_000_000_000 },
      },
      201
    );
    return result.token as string;
  }

  const { AgentCapability } = await import('../../types');
  token = await register('admin', 'ADMIN', [...AgentCapability.options]);
  await db.prepare(`UPDATE agents SET single_transaction_limit = 100000000000`).run();

  return {
    db,
    env,
    call,
    register,
    useToken: (next: string) => {
      const previous = token;
      token = next;
      return previous;
    },

    /** Onboard a customer and complete identity verification. */
    async customer(name = 'Avery Quill') {
      const [first, last] = name.split(' ');
      const customer = await call(
        'POST',
        '/customers',
        { type: 'INDIVIDUAL', name, legal_first_name: first, legal_last_name: last },
        201
      );
      await call('POST', `/customers/${customer.id}/cip`, {
        verified: true,
        identification: { type: 'PASSPORT', issuing_region: 'NY', last4: '1234' },
      });
      return customer.id as string;
    },

    async account(owner: string, type = 'CH', deposit = 0, extra = {}) {
      const account = await call(
        'POST',
        '/accounts',
        {
          type,
          segment: type === 'MC' ? 'COMM' : 'RETL',
          owner_id: owner,
          ...(deposit ? { initial_deposit: { value: deposit, currency: 'FXUSD' } } : {}),
          ...extra,
        },
        201
      );
      return account.id as string;
    },

    async balance(accountId: string) {
      const row = await db
        .prepare(`SELECT balance_ledger AS ledger, balance_available AS available, balance_held AS held FROM accounts WHERE id = ?`)
        .bind(accountId)
        .first();
      return row as { ledger: number; available: number; held: number };
    },

    advance: (days: number, run_jobs = false) =>
      call('POST', '/testing/time/advance', { advance_by: `P${days}D`, run_jobs }),

    /** Double entry: value is only ever moved, so totals never change. */
    async assertBalanced() {
      const rows = await db
        .prepare(`SELECT currency, SUM(balance_ledger) AS total FROM accounts GROUP BY currency`)
        .all();
      const totals = Object.fromEntries(rows.results.map((r) => [r.currency, r.total]));
      expect(totals).toEqual({ FXUSD: 100_000_000_000, FXEUR: 0, FXGBP: 0 });
    },
  };
}
