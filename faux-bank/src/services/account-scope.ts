import { Agent } from '../types';
import { ALL_SYSTEM_ACCOUNT_IDS } from './system-accounts';

/**
 * Account Scope
 *
 * An agent's account patterns as a SQL condition, so that listings are filtered
 * before they are counted and paged.
 */
export interface AccountScope {
  /** Condition: the column's account is in scope. */
  on(column: string): string;
  /** Condition: at least one of the columns' accounts is in scope. */
  any(...columns: string[]): string;
  /** Values to bind for a condition covering this many columns: one each. */
  params(columns?: number): string[];
}

/** Letters in an account ID, dashes included. */
const ACCOUNT_ID_LENGTH = 19;

export function accountScope(agent: Pick<Agent, 'account_patterns'> | null): AccountScope {
  const patterns = agent?.account_patterns ?? [];
  if (patterns.length === 0) return { on: () => '1', any: () => '1', params: () => [] };

  // Account IDs are capital letters and dashes, so a pattern holding anything
  // else, or too many letters, matches none. Leaving those out also keeps GLOB
  // from reading ? and [ as wildcards, and every pattern within D1's 50 bytes.
  const globs = patterns
    .map((pattern) => pattern.replace(/\*+/g, '*'))
    .filter(
      (pattern) =>
        /^[A-Z*-]*$/.test(pattern) && pattern.replace(/\*/g, '').length <= ACCOUNT_ID_LENGTH
    );

  // The inner SELECT renames json_each's columns, one of which is called id.
  // The bank is the other side of most entries and some of its accounts look
  // like customer ones, so a pattern such as CH-* must not match them.
  const bankAccounts = ALL_SYSTEM_ACCOUNT_IDS.map((id) => `'${id}'`).join(', ');
  const on = (column: string) =>
    globs.length
      ? `(${column} NOT IN (${bankAccounts}) AND EXISTS (
          SELECT 1 FROM (SELECT value AS scope_glob FROM json_each(?)) WHERE ${column} GLOB scope_glob))`
      : '0';
  return {
    on,
    any: (...columns) => `(${columns.map(on).join(' OR ')})`,
    params: (columns = 1) =>
      globs.length ? Array.from({ length: columns }, () => JSON.stringify(globs)) : [],
  };
}
