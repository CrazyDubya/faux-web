/**
 * Daily amount limit, exercised through the real POST /transactions route.
 * DB is real SQL: node:sqlite with the repo's own migration (no mocked queries).
 * KV is a Map. Nothing in the app code under test is stubbed.
 */
import { describe, it, expect, beforeEach } from 'vitest';
import { DatabaseSync } from 'node:sqlite';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { Hono } from 'hono';
import { transactions } from '../../routes/transactions';
import { generateAccountId } from '../../utils/account-id';

function d1(db: DatabaseSync): any {
  const stmt = (sql: string, params: unknown[] = []) => ({
    bind: (...p: unknown[]) => stmt(sql, p),
    first: async () => (db.prepare(sql).get(...(params as any[])) as any) ?? null,
    all: async () => ({ results: db.prepare(sql).all(...(params as any[])) }),
    run: async () => {
      const { changes } = db.prepare(sql).run(...(params as any[]));
      return { success: true, meta: { changes: Number(changes) } };
    },
    _run: () => db.prepare(sql).run(...(params as any[])),
  });
  return {
    prepare: (sql: string) => stmt(sql),
    batch: async (stmts: any[]) => { for (const s of stmts) s._run(); return []; },
  };
}

function kv() {
  const m = new Map<string, string>();
  return {
    get: async (k: string, t?: string) => (m.has(k) ? (t === 'json' ? JSON.parse(m.get(k)!) : m.get(k)) : null),
    put: async (k: string, v: string) => { m.set(k, v); },
  };
}

describe('daily_amount_limit', () => {
  let app: Hono<any>;
  let env: any;
  let a: string;
  let b: string;

  beforeEach(() => {
    const db = new DatabaseSync(':memory:');
    db.exec(readFileSync(join(__dirname, '../../../migrations/0001_initial_schema.sql'), 'utf8'));
    db.exec(`INSERT INTO customers (id, type, name) VALUES ('c1', 'INDIVIDUAL', 'x')`);
    a = generateAccountId('CH', 'RETL');
    b = generateAccountId('CH', 'RETL');
    for (const id of [a, b]) {
      db.prepare(`INSERT INTO accounts (id, type, segment, owner_id, balance_available, balance_ledger) VALUES (?, 'CH', 'RETL', 'c1', 1000000, 1000000)`).run(id);
    }
    db.exec(`INSERT INTO agents (id, type, token_hash, capabilities) VALUES ('ag1', 'ADMIN', 'h', '[]')`);
    env = { DB: d1(db), SESSIONS: kv() };
    app = new Hono();
    app.use('*', async (c, next) => {
      c.set('agent', {
        id: 'ag1', type: 'ADMIN', status: 'ACTIVE', capabilities: ['PAYMENT_INITIATE'],
        account_patterns: [], requests_per_minute: 100, transactions_per_minute: 50,
        daily_amount_limit: 1000, single_transaction_limit: 500,
      } as any);
      c.set('agentId', 'ag1');
      await next();
    });
    app.route('/', transactions);
  });

  const post = (amount: number) =>
    app.request('/', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ type: 'TRANSFER', amount: { value: amount }, debit_account: a, credit_account: b }),
    }, env);

  it('rejects a transaction that would push the day over the limit', async () => {
    expect((await post(500)).status).toBe(201);
    expect((await post(500)).status).toBe(201); // total 1000 = limit, allowed
    const over = await post(500); // total 1500 > 1000
    expect(over.status).not.toBe(201);
  });

  it('a request that fails the daily limit is not counted toward it', async () => {
    expect((await post(500)).status).toBe(201);
    expect((await post(500)).status).toBe(201);
    expect((await post(500)).status).not.toBe(201);
    expect((await post(1)).status).not.toBe(201); // still at 1000
  });
});
