// Customer sign-in: a bearer token, of which only the hash is stored
import type { Context } from 'hono';
import type { Env } from './types';

async function hash(value: string): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(value));
  return [...new Uint8Array(digest)].map((byte) => byte.toString(16).padStart(2, '0')).join('');
}

function newToken(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(32));
  return `shop_${[...bytes].map((byte) => byte.toString(16).padStart(2, '0')).join('')}`;
}

/** Open a customer record and return the token that proves ownership of it. */
export async function registerCustomer(db: D1Database): Promise<{ customerId: string; token: string }> {
  const customerId = crypto.randomUUID();
  const token = newToken();
  await db
    .prepare('INSERT INTO customers (id, token_hash) VALUES (?, ?)')
    .bind(customerId, await hash(token))
    .run();
  return { customerId, token };
}

/** Give an existing customer a new token, ending the old one. Null if unknown. */
export async function reissueToken(db: D1Database, customerId: string): Promise<string | null> {
  const token = newToken();
  const updated = await db
    .prepare('UPDATE customers SET token_hash = ? WHERE id = ? RETURNING id')
    .bind(await hash(token), customerId)
    .first();
  return updated ? token : null;
}

/** The customer making a request, or null without a valid token. */
export async function authenticate(c: Context<{ Bindings: Env }>): Promise<string | null> {
  const token = /^Bearer (.+)$/.exec(c.req.header('Authorization') ?? '')?.[1];
  if (!token) return null;
  const row = await c.env.DB
    .prepare('SELECT id FROM customers WHERE token_hash = ?')
    .bind(await hash(token))
    .first<{ id: string }>();
  return row?.id ?? null;
}

/** Whether a request carries the operator's secret. Never so when none is set. */
export async function isOperator(c: Context<{ Bindings: Env }>): Promise<boolean> {
  const given = c.req.header('X-Admin-Token');
  if (!given || !c.env.ADMIN_TOKEN) return false;
  // Comparing hashes keeps the time taken from giving the secret away
  return (await hash(given)) === (await hash(c.env.ADMIN_TOKEN));
}
