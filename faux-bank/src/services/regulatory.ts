import { D1Database } from '@cloudflare/workers-types';
import {
  CurrencyTransactionReport,
  SuspiciousActivityReport,
  SanctionsScreening,
  ScreeningStatus,
  ScreeningMatch,
  ScreenNameRequest,
  ReviewScreeningRequest,
  CreateSarRequest,
  ReportStatus,
  SuspiciousActivityType,
  SanctionsListType,
  CurrencyCode,
  CTR_THRESHOLD,
  CTR_FILING_DEADLINE_DAYS,
  SAR_THRESHOLD_WITH_SUSPECT,
  SAR_THRESHOLD_NO_SUSPECT,
  SAR_FILING_DEADLINE_DAYS,
  STRUCTURING_BAND_FLOOR,
  SCREENING_MATCH_THRESHOLD,
  OFAC_REPORTING_DEADLINE_DAYS,
  formatAmount,
} from '../types';
import {
  generateCtrId,
  generateSarId,
  generateScreeningId,
} from '../utils/ids';
import { Errors } from '../utils/errors';
import { getNow } from '../utils/clock';
import { compareNames, normalizeName } from '../utils/name-match';
import { addDays, addBusinessDays, toBusinessDate } from '../utils/dates';
import { CustomerScope } from './account-scope';
import { SYSTEM_ACCOUNTS } from './system-accounts';

/**
 * Regulatory Service
 *
 * Bank Secrecy Act obligations: aggregating reportable currency activity into
 * currency transaction reports, raising suspicious activity reports, and
 * screening names against the blocked-persons list.
 */

export interface CtrAggregationResult {
  reports_created: number;
  reports_updated: number;
  total_reported: number;
}

export interface StructuringDetectionResult {
  reports_created: number;
  customers_flagged: string[];
}

export interface ListReportsOptions {
  scope?: CustomerScope;
  status?: ReportStatus;
  customer_id?: string;
  from_date?: string;
  to_date?: string;
  limit?: number;
}

export interface RegulatoryService {
  // Sanctions screening
  screenName(request: ScreenNameRequest): Promise<SanctionsScreening>;
  getScreening(screeningId: string): Promise<SanctionsScreening | null>;
  listScreenings(options?: {
    status?: ScreeningStatus;
    limit?: number;
    scope?: CustomerScope;
  }): Promise<SanctionsScreening[]>;
  reviewScreening(
    screeningId: string,
    request: ReviewScreeningRequest,
    agentId?: string
  ): Promise<SanctionsScreening>;

  /** Whether a reviewer already ruled out a match for this customer's counterparty. */
  wasCleared(customerId: string, name: string): Promise<boolean>;

  // Currency transaction reports
  aggregateCtrs(businessDate: string): Promise<CtrAggregationResult>;
  getCtr(reportId: string): Promise<CurrencyTransactionReport | null>;
  listCtrs(options?: ListReportsOptions): Promise<CurrencyTransactionReport[]>;
  fileCtr(reportId: string, agentId?: string, notes?: string): Promise<CurrencyTransactionReport>;

  // Suspicious activity reports
  createSar(request: CreateSarRequest): Promise<SuspiciousActivityReport>;
  getSar(reportId: string): Promise<SuspiciousActivityReport | null>;
  listSars(options?: ListReportsOptions): Promise<SuspiciousActivityReport[]>;
  fileSar(reportId: string, agentId?: string, notes?: string): Promise<SuspiciousActivityReport>;
  /** Scan recent cash activity for deposits patterned to stay under the threshold. */
  detectStructuring(businessDate: string, lookbackDays?: number): Promise<StructuringDetectionResult>;
}

export function createRegulatoryService(db: D1Database): RegulatoryService {
  return {
    async screenName(request: ScreenNameRequest) {
      const normalized = normalizeName(request.name);

      // The list is small enough to score in full, which avoids missing a
      // match that indexing on a prefix would skip.
      const listResult = await db
        .prepare(`SELECT id, list_type, name, normalized_name, aliases, program, country FROM sanctions_list`)
        .all();

      const matches: ScreeningMatch[] = [];

      for (const row of listResult.results || []) {
        const entry = row as Record<string, unknown>;
        const candidates: string[] = [entry.name as string];

        try {
          const aliases = JSON.parse((entry.aliases as string) || '[]');
          if (Array.isArray(aliases)) candidates.push(...aliases.map(String));
        } catch {
          // A malformed alias list should not stop the rest of the screen.
        }

        // Score against the primary name and every alias, keeping the best.
        let bestScore = 0;
        let bestName = entry.name as string;
        for (const candidate of candidates) {
          const score = compareNames(normalized, candidate);
          if (score > bestScore) {
            bestScore = score;
            bestName = candidate;
          }
        }

        if (bestScore >= SCREENING_MATCH_THRESHOLD) {
          matches.push({
            list_entry_id: entry.id as string,
            matched_name: bestName,
            score: Number(bestScore.toFixed(4)),
            list_type: entry.list_type as SanctionsListType,
            program: (entry.program as string) ?? undefined,
          });
        }
      }

      matches.sort((a, b) => b.score - a.score);

      // A politically exposed person is a due diligence flag, not a prohibition,
      // so PEP matches are recorded without blocking.
      const blocking = matches.filter((m) => m.list_type !== 'PEP');
      const highestScore = matches.length > 0 ? matches[0].score : 0;

      // An exact match is treated as confirmed; anything else above the
      // threshold needs a human to adjudicate before funds move.
      const status: ScreeningStatus =
        blocking.length === 0 ? 'CLEAR' : blocking[0].score >= 1 ? 'CONFIRMED_MATCH' : 'POTENTIAL_MATCH';

      const screeningId = generateScreeningId();
      const now = await getNow(db);
      const nowIso = now.toISOString();

      const reportingDeadline =
        status === 'CONFIRMED_MATCH'
          ? addBusinessDays(toBusinessDate(nowIso), OFAC_REPORTING_DEADLINE_DAYS)
          : null;

      await db
        .prepare(
          `INSERT INTO sanctions_screenings (
            id, status, subject_name, subject_country, context, customer_id,
            reference_id, matches, highest_score, reporting_deadline, created_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
        )
        .bind(
          screeningId,
          status,
          request.name,
          request.country ?? null,
          request.context,
          request.customer_id ?? null,
          request.reference_id ?? null,
          JSON.stringify(matches),
          highestScore,
          reportingDeadline,
          nowIso
        )
        .run();

      if (request.customer_id) {
        await db
          .prepare(`UPDATE customers SET sanctions_screened_at = ? WHERE id = ?`)
          .bind(nowIso, request.customer_id)
          .run();
      }

      const screening = await this.getScreening(screeningId);
      if (!screening) throw Errors.internalError('Screening did not persist');
      return screening;
    },

    async getScreening(screeningId: string) {
      const row = await db
        .prepare(`SELECT * FROM sanctions_screenings WHERE id = ?`)
        .bind(screeningId)
        .first();
      return row ? mapRowToScreening(row) : null;
    },

    async listScreenings(options = {}) {
      let query = `SELECT * FROM sanctions_screenings WHERE ${options.scope?.on('customer_id') ?? '1'}`;
      const params: unknown[] = [...(options.scope?.params() ?? [])];

      if (options.status) {
        query += ` AND status = ?`;
        params.push(options.status);
      }

      query += ` ORDER BY created_at DESC LIMIT ?`;
      params.push(Math.min(options.limit ?? 50, 200));

      const result = await db.prepare(query).bind(...params).all();
      return (result.results || []).map(mapRowToScreening);
    },

    async reviewScreening(screeningId: string, request: ReviewScreeningRequest, agentId?: string) {
      const screening = await this.getScreening(screeningId);
      if (!screening) {
        throw Errors.validationError({ screening_id: ['Screening not found'] });
      }

      if (screening.status === 'CLEAR') {
        throw Errors.validationError({
          screening_id: ['A clear screening has nothing to adjudicate'],
        });
      }

      const now = (await getNow(db)).toISOString();
      const reportingDeadline =
        request.decision === 'CONFIRMED_MATCH'
          ? addBusinessDays(toBusinessDate(now), OFAC_REPORTING_DEADLINE_DAYS)
          : null;

      await db
        .prepare(
          `UPDATE sanctions_screenings SET
            status = ?, reviewed_by = ?, review_notes = ?, reviewed_at = ?,
            reporting_deadline = COALESCE(?, reporting_deadline)
           WHERE id = ?`
        )
        .bind(request.decision, agentId ?? null, request.notes, now, reportingDeadline, screeningId)
        .run();

      const updated = await this.getScreening(screeningId);
      if (!updated) throw Errors.internalError('Screening update did not persist');
      return updated;
    },

    async wasCleared(customerId: string, name: string) {
      const row = await db
        .prepare(
          `SELECT status FROM sanctions_screenings
           WHERE customer_id = ? AND subject_name = ? AND context = 'ACH_TRANSFER'
             AND reviewed_at IS NOT NULL
           ORDER BY reviewed_at DESC LIMIT 1`
        )
        .bind(customerId, name)
        .first();
      return row?.status === 'FALSE_POSITIVE';
    },

    async aggregateCtrs(businessDate: string) {
      // Cash transactions are those crossing the teller line, which is what
      // currency reporting covers; card and transfer activity is out of scope,
      // as is an opening deposit, which the bank funds from its own accounts.
      const result = await db
        .prepare(
          `SELECT
             a.owner_id AS customer_id,
             t.id AS transaction_id,
             t.type AS type,
             t.amount AS amount,
             t.currency AS currency,
             CASE WHEN t.type = 'DEPOSIT' THEN t.credit_account_id ELSE t.debit_account_id END AS account_id
           FROM transactions t
           JOIN accounts a
             ON a.id = CASE WHEN t.type = 'DEPOSIT' THEN t.credit_account_id ELSE t.debit_account_id END
           WHERE t.type IN ('DEPOSIT', 'WITHDRAWAL')
             AND '${SYSTEM_ACCOUNTS.EXTERNAL}' IN (t.debit_account_id, t.credit_account_id)
             AND t.status = 'POSTED'
             AND date(t.created_at) = ?
             AND a.owner_id NOT IN ('SYSTEM', 'EXTERNAL')`
        )
        .bind(businessDate)
        .all();

      interface Bucket {
        cashIn: number;
        cashOut: number;
        transactionIds: string[];
        accountIds: Set<string>;
        currency: CurrencyCode;
      }

      const byCustomer = new Map<string, Bucket>();

      for (const row of result.results || []) {
        const r = row as Record<string, unknown>;
        const customerId = r.customer_id as string;
        const amount = r.amount as number;

        const bucket =
          byCustomer.get(customerId) ??
          {
            cashIn: 0,
            cashOut: 0,
            transactionIds: [],
            accountIds: new Set<string>(),
            currency: ((r.currency as CurrencyCode) || 'FXUSD') as CurrencyCode,
          };

        if (r.type === 'DEPOSIT') bucket.cashIn += amount;
        else bucket.cashOut += amount;

        bucket.transactionIds.push(r.transaction_id as string);
        bucket.accountIds.add(r.account_id as string);
        byCustomer.set(customerId, bucket);
      }

      const filingDeadline = addDays(businessDate, CTR_FILING_DEADLINE_DAYS);
      const now = (await getNow(db)).toISOString();

      let created = 0;
      let updated = 0;
      let totalReported = 0;

      for (const [customerId, bucket] of byCustomer) {
        // Cash in and cash out are aggregated separately; a report is required
        // when either direction breaches the threshold.
        const total = bucket.cashIn + bucket.cashOut;
        if (bucket.cashIn <= CTR_THRESHOLD && bucket.cashOut <= CTR_THRESHOLD) continue;

        totalReported += total;

        const existing = await db
          .prepare(
            `SELECT id, status FROM currency_transaction_reports WHERE customer_id = ? AND business_date = ?`
          )
          .bind(customerId, businessDate)
          .first();

        if (existing) {
          // A filed report is immutable; only drafts are refreshed.
          if (existing.status === 'FILED') continue;

          await db
            .prepare(
              `UPDATE currency_transaction_reports SET
                total_amount = ?, cash_in = ?, cash_out = ?, transaction_count = ?,
                transaction_ids = ?, account_ids = ?, updated_at = ?
               WHERE id = ?`
            )
            .bind(
              total,
              bucket.cashIn,
              bucket.cashOut,
              bucket.transactionIds.length,
              JSON.stringify(bucket.transactionIds),
              JSON.stringify([...bucket.accountIds]),
              now,
              existing.id as string
            )
            .run();
          updated++;
        } else {
          await db
            .prepare(
              `INSERT INTO currency_transaction_reports (
                id, customer_id, business_date, status, total_amount, cash_in, cash_out,
                currency, transaction_count, transaction_ids, account_ids,
                filing_deadline, created_at, updated_at
              ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
            )
            .bind(
              generateCtrId(),
              customerId,
              businessDate,
              'PENDING_REVIEW',
              total,
              bucket.cashIn,
              bucket.cashOut,
              bucket.currency,
              bucket.transactionIds.length,
              JSON.stringify(bucket.transactionIds),
              JSON.stringify([...bucket.accountIds]),
              filingDeadline,
              now,
              now
            )
            .run();
          created++;
        }
      }

      return { reports_created: created, reports_updated: updated, total_reported: totalReported };
    },

    async getCtr(reportId: string) {
      const row = await db
        .prepare(`SELECT * FROM currency_transaction_reports WHERE id = ?`)
        .bind(reportId)
        .first();
      return row ? mapRowToCtr(row) : null;
    },

    async listCtrs(options: ListReportsOptions = {}) {
      const { query, params } = buildReportQuery('currency_transaction_reports', options, 'business_date');
      const result = await db.prepare(query).bind(...params).all();
      return (result.results || []).map(mapRowToCtr);
    },

    async fileCtr(reportId: string, agentId?: string, notes?: string) {
      const report = await this.getCtr(reportId);
      if (!report) throw Errors.reportNotFound(reportId);

      if (report.status === 'FILED') {
        throw Errors.validationError({ status: ['Report has already been filed'] });
      }

      const now = (await getNow(db)).toISOString();
      await db
        .prepare(
          `UPDATE currency_transaction_reports SET status = 'FILED', filed_at = ?, filed_by = ?,
            review_notes = COALESCE(?, review_notes), updated_at = ?
           WHERE id = ?`
        )
        .bind(now, agentId ?? null, notes ?? null, now, reportId)
        .run();

      const filed = await this.getCtr(reportId);
      if (!filed) throw Errors.reportNotFound(reportId);
      return filed;
    },

    async createSar(request: CreateSarRequest) {
      // The filing threshold is lower when the bank can name a suspect.
      const threshold = request.suspect_identified
        ? SAR_THRESHOLD_WITH_SUSPECT
        : SAR_THRESHOLD_NO_SUSPECT;

      if (request.amount.value < threshold) {
        throw Errors.validationError({
          amount: [
            `Amount is below the ${request.suspect_identified ? 'identified-suspect' : 'unidentified-suspect'} reporting threshold of ${threshold}`,
          ],
        });
      }

      if (request.customer_id !== undefined) {
        const customer = await db
          .prepare(`SELECT id FROM customers WHERE id = ?`)
          .bind(request.customer_id)
          .first();
        if (!customer) throw Errors.customerNotFound(request.customer_id);
      }

      const reportId = generateSarId();
      const now = await getNow(db);
      const nowIso = now.toISOString();
      const filingDeadline = addDays(toBusinessDate(nowIso), SAR_FILING_DEADLINE_DAYS);

      await db
        .prepare(
          `INSERT INTO suspicious_activity_reports (
            id, customer_id, status, activity_type, suspect_identified,
            total_amount, currency, transaction_ids, account_ids,
            activity_start_date, activity_end_date, detected_at, filing_deadline,
            narrative, detection_score, created_at, updated_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
        )
        .bind(
          reportId,
          request.customer_id ?? null,
          'PENDING_REVIEW',
          request.activity_type,
          request.suspect_identified ? 1 : 0,
          request.amount.value,
          request.amount.currency,
          JSON.stringify(request.transaction_ids),
          JSON.stringify(request.account_ids),
          request.activity_start_date,
          request.activity_end_date,
          nowIso,
          filingDeadline,
          request.narrative,
          0,
          nowIso,
          nowIso
        )
        .run();

      const created = await this.getSar(reportId);
      if (!created) throw Errors.internalError('Report did not persist');
      return created;
    },

    async getSar(reportId: string) {
      const row = await db
        .prepare(`SELECT * FROM suspicious_activity_reports WHERE id = ?`)
        .bind(reportId)
        .first();
      return row ? mapRowToSar(row) : null;
    },

    async listSars(options: ListReportsOptions = {}) {
      const { query, params } = buildReportQuery(
        'suspicious_activity_reports',
        options,
        'activity_end_date'
      );
      const result = await db.prepare(query).bind(...params).all();
      return (result.results || []).map(mapRowToSar);
    },

    async fileSar(reportId: string, agentId?: string, notes?: string) {
      const report = await this.getSar(reportId);
      if (!report) throw Errors.reportNotFound(reportId);

      if (report.status === 'FILED') {
        throw Errors.validationError({ status: ['Report has already been filed'] });
      }

      const now = (await getNow(db)).toISOString();
      await db
        .prepare(
          `UPDATE suspicious_activity_reports SET status = 'FILED', filed_at = ?, filed_by = ?,
            review_notes = COALESCE(?, review_notes), updated_at = ?
           WHERE id = ?`
        )
        .bind(now, agentId ?? null, notes ?? null, now, reportId)
        .run();

      const filed = await this.getSar(reportId);
      if (!filed) throw Errors.reportNotFound(reportId);
      return filed;
    },

    async detectStructuring(businessDate: string, lookbackDays: number = 5) {
      const windowStart = addDays(businessDate, -lookbackDays);

      // Structuring looks like several cash transactions deliberately sized
      // just below the reporting threshold. Individually none is reportable;
      // together they breach it.
      const result = await db
        .prepare(
          `SELECT
             a.owner_id AS customer_id,
             t.id AS transaction_id,
             t.amount AS amount,
             t.currency AS currency,
             date(t.created_at) AS business_date,
             CASE WHEN t.type = 'DEPOSIT' THEN t.credit_account_id ELSE t.debit_account_id END AS account_id
           FROM transactions t
           JOIN accounts a
             ON a.id = CASE WHEN t.type = 'DEPOSIT' THEN t.credit_account_id ELSE t.debit_account_id END
           WHERE t.type IN ('DEPOSIT', 'WITHDRAWAL')
             AND '${SYSTEM_ACCOUNTS.EXTERNAL}' IN (t.debit_account_id, t.credit_account_id)
             AND t.status = 'POSTED'
             AND date(t.created_at) BETWEEN ? AND ?
             AND t.amount >= ?
             AND t.amount < ?
             AND a.owner_id NOT IN ('SYSTEM', 'EXTERNAL')
           ORDER BY t.created_at`
        )
        .bind(windowStart, businessDate, STRUCTURING_BAND_FLOOR, CTR_THRESHOLD)
        .all();

      interface Suspect {
        total: number;
        transactionIds: string[];
        accountIds: Set<string>;
        dates: string[];
        currency: CurrencyCode;
      }

      const byCustomer = new Map<string, Suspect>();

      for (const row of result.results || []) {
        const r = row as Record<string, unknown>;
        const customerId = r.customer_id as string;

        const suspect =
          byCustomer.get(customerId) ??
          {
            total: 0,
            transactionIds: [],
            accountIds: new Set<string>(),
            dates: [],
            currency: ((r.currency as CurrencyCode) || 'FXUSD') as CurrencyCode,
          };

        suspect.total += r.amount as number;
        suspect.transactionIds.push(r.transaction_id as string);
        suspect.accountIds.add(r.account_id as string);
        suspect.dates.push(r.business_date as string);
        byCustomer.set(customerId, suspect);
      }

      const flagged: string[] = [];
      let createdCount = 0;

      for (const [customerId, suspect] of byCustomer) {
        // Two or more near-threshold transactions that together exceed the
        // threshold is the pattern worth reviewing.
        if (suspect.transactionIds.length < 2) continue;
        if (suspect.total <= CTR_THRESHOLD) continue;

        // The window slides daily, so only raise a report when it holds
        // activity that earlier reports have not already covered.
        const earlier = await db
          .prepare(
            `SELECT transaction_ids FROM suspicious_activity_reports
             WHERE customer_id = ? AND activity_type = 'STRUCTURING' AND activity_end_date >= ?`
          )
          .bind(customerId, windowStart)
          .all();
        const covered = new Set(
          (earlier.results || []).flatMap((row) => parseIdArray(row.transaction_ids))
        );
        if (suspect.transactionIds.every((id) => covered.has(id))) continue;

        const sortedDates = [...suspect.dates].sort();
        const narrative =
          `Detected ${suspect.transactionIds.length} cash transactions between ` +
          `${sortedDates[0]} and ${sortedDates[sortedDates.length - 1]}, each individually below the ` +
          `currency transaction reporting threshold but totalling ${formatAmount({ value: suspect.total, currency: suspect.currency }).display} across ` +
          `${suspect.accountIds.size} account(s). The pattern is consistent with structuring ` +
          `to evade the reporting requirement.`;

        const now = (await getNow(db)).toISOString();
        const detectionScore = Math.min(
          1,
          0.5 + 0.1 * suspect.transactionIds.length + 0.1 * suspect.accountIds.size
        );

        await db
          .prepare(
            `INSERT INTO suspicious_activity_reports (
              id, customer_id, status, activity_type, suspect_identified,
              total_amount, currency, transaction_ids, account_ids,
              activity_start_date, activity_end_date, detected_at, filing_deadline,
              narrative, detection_score, created_at, updated_at
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
          )
          .bind(
            generateSarId(),
            customerId,
            'PENDING_REVIEW',
            'STRUCTURING',
            1,
            suspect.total,
            suspect.currency,
            JSON.stringify(suspect.transactionIds),
            JSON.stringify([...suspect.accountIds]),
            sortedDates[0],
            businessDate,
            now,
            addDays(businessDate, SAR_FILING_DEADLINE_DAYS),
            narrative,
            Number(detectionScore.toFixed(2)),
            now,
            now
          )
          .run();

        flagged.push(customerId);
        createdCount++;
      }

      return { reports_created: createdCount, customers_flagged: flagged };
    },
  };
}

function buildReportQuery(
  table: string,
  options: ListReportsOptions,
  dateColumn: string
): { query: string; params: unknown[] } {
  let query = `SELECT * FROM ${table} WHERE ${options.scope?.on('customer_id') ?? '1'}`;
  const params: unknown[] = [...(options.scope?.params() ?? [])];

  if (options.status) {
    query += ` AND status = ?`;
    params.push(options.status);
  }
  if (options.customer_id) {
    query += ` AND customer_id = ?`;
    params.push(options.customer_id);
  }
  if (options.from_date) {
    query += ` AND ${dateColumn} >= ?`;
    params.push(options.from_date);
  }
  if (options.to_date) {
    query += ` AND ${dateColumn} <= ?`;
    params.push(options.to_date);
  }

  query += ` ORDER BY created_at DESC LIMIT ?`;
  params.push(Math.min(options.limit ?? 50, 200));

  return { query, params };
}

function parseIdArray(value: unknown): string[] {
  if (!value || typeof value !== 'string') return [];
  try {
    const parsed = JSON.parse(value);
    return Array.isArray(parsed) ? parsed.map(String) : [];
  } catch {
    return [];
  }
}

function mapRowToCtr(row: Record<string, unknown>): CurrencyTransactionReport {
  const currency = ((row.currency as string) || 'FXUSD') as CurrencyCode;

  return {
    id: row.id as string,
    customer_id: row.customer_id as string,
    business_date: row.business_date as string,
    status: row.status as ReportStatus,
    total_amount: { value: row.total_amount as number, currency },
    cash_in: { value: row.cash_in as number, currency },
    cash_out: { value: row.cash_out as number, currency },
    transaction_count: row.transaction_count as number,
    transaction_ids: parseIdArray(row.transaction_ids),
    account_ids: parseIdArray(row.account_ids),
    filing_deadline: row.filing_deadline as string,
    filed_at: (row.filed_at as string) ?? undefined,
    filed_by: (row.filed_by as string) ?? undefined,
    review_notes: (row.review_notes as string) ?? undefined,
    created_at: row.created_at as string,
    updated_at: row.updated_at as string,
  };
}

function mapRowToSar(row: Record<string, unknown>): SuspiciousActivityReport {
  const currency = ((row.currency as string) || 'FXUSD') as CurrencyCode;

  return {
    id: row.id as string,
    customer_id: (row.customer_id as string) ?? undefined,
    status: row.status as ReportStatus,
    activity_type: row.activity_type as SuspiciousActivityType,
    suspect_identified: Boolean(row.suspect_identified),
    total_amount: { value: row.total_amount as number, currency },
    transaction_ids: parseIdArray(row.transaction_ids),
    account_ids: parseIdArray(row.account_ids),
    activity_start_date: row.activity_start_date as string,
    activity_end_date: row.activity_end_date as string,
    detected_at: row.detected_at as string,
    filing_deadline: row.filing_deadline as string,
    filed_at: (row.filed_at as string) ?? undefined,
    filed_by: (row.filed_by as string) ?? undefined,
    narrative: row.narrative as string,
    detection_score: (row.detection_score as number) ?? 0,
    review_notes: (row.review_notes as string) ?? undefined,
    created_at: row.created_at as string,
    updated_at: row.updated_at as string,
  };
}

function mapRowToScreening(row: Record<string, unknown>): SanctionsScreening {
  let matches: ScreeningMatch[] = [];
  try {
    const parsed = JSON.parse((row.matches as string) || '[]');
    if (Array.isArray(parsed)) matches = parsed as ScreeningMatch[];
  } catch {
    matches = [];
  }

  return {
    id: row.id as string,
    status: row.status as ScreeningStatus,
    subject_name: row.subject_name as string,
    subject_country: (row.subject_country as string) ?? undefined,
    context: row.context as SanctionsScreening['context'],
    customer_id: (row.customer_id as string) ?? undefined,
    reference_id: (row.reference_id as string) ?? undefined,
    matches,
    highest_score: (row.highest_score as number) ?? 0,
    blocked_amount: (row.blocked_amount as number) ?? undefined,
    reporting_deadline: (row.reporting_deadline as string) ?? undefined,
    reviewed_by: (row.reviewed_by as string) ?? undefined,
    review_notes: (row.review_notes as string) ?? undefined,
    reviewed_at: (row.reviewed_at as string) ?? undefined,
    created_at: row.created_at as string,
  };
}
