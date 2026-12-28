import { D1Database } from '@cloudflare/workers-types';
import {
  CustomerProfile,
  CreateCustomerRequest,
  UpdateCustomerRequest,
  AddBeneficialOwnerRequest,
  BeneficialOwner,
  SetRiskRatingRequest,
  CompleteCipRequest,
  CipStatus,
  RiskRating,
  CustomerType,
  CustomerStatus,
  Address,
  PhoneNumber,
  Identification,
  BENEFICIAL_OWNERSHIP_THRESHOLD_BPS,
} from '../types';
import {
  generateCustomerId,
  generateBeneficialOwnerId,
  generateLogId,
  hashToken,
} from '../utils/ids';
import { Errors } from '../utils/errors';
import { getNow } from '../utils/clock';
import { applyCursor, encodeCursor } from '../utils/cursor';
import { CustomerScope } from './account-scope';
import { createRegulatoryService } from './regulatory';

/**
 * Customer Service
 *
 * Owns the identity record behind every account: who the customer is, whether
 * their identity has been verified, how risky they are, and — for legal
 * entities — which individuals stand behind them.
 */

export interface BeneficialOwnershipCheck {
  /** True when the disclosed owners satisfy the CDD rule. */
  complete: boolean;
  total_ownership_bps: number;
  has_control_person: boolean;
  owner_count: number;
  issues: string[];
}

export interface ListCustomersOptions {
  scope?: CustomerScope;
  /** Text found in the name, email or ID. */
  q?: string;
  type?: CustomerType;
  status?: CustomerStatus;
  risk_rating?: RiskRating;
  cip_status?: CipStatus;
  limit?: number;
  cursor?: string;
}

export interface CustomerService {
  createCustomer(request: CreateCustomerRequest, agentId?: string): Promise<CustomerProfile>;
  getCustomer(customerId: string): Promise<CustomerProfile | null>;
  listCustomers(
    options?: ListCustomersOptions
  ): Promise<{ customers: CustomerProfile[]; next_cursor?: string }>;
  updateCustomer(
    customerId: string,
    request: UpdateCustomerRequest,
    agentId?: string
  ): Promise<CustomerProfile>;
  completeCip(
    customerId: string,
    request: CompleteCipRequest,
    agentId?: string
  ): Promise<CustomerProfile>;
  setRiskRating(
    customerId: string,
    request: SetRiskRatingRequest,
    agentId?: string
  ): Promise<CustomerProfile>;
  addBeneficialOwner(
    customerId: string,
    request: AddBeneficialOwnerRequest,
    agentId?: string
  ): Promise<BeneficialOwner>;
  listBeneficialOwners(customerId: string): Promise<BeneficialOwner[]>;
  verifyBeneficialOwner(customerId: string, ownerId: string): Promise<BeneficialOwner>;
  removeBeneficialOwner(customerId: string, ownerId: string): Promise<void>;
  checkBeneficialOwnership(customerId: string): Promise<BeneficialOwnershipCheck>;
  /** Throws unless the customer has cleared CIP and is not prohibited. */
  assertCanTransact(customerId: string): Promise<CustomerProfile>;
  /** Whether a prohibited rating or a closed or suspended profile bars all movement. */
  isBarred(customerId: string): Promise<boolean>;
}

export function createCustomerService(db: D1Database): CustomerService {
  const regulatory = createRegulatoryService(db);

  /** Load a customer to change it. The bank's own records are off limits. */
  async function requireEditable(customerId: string): Promise<CustomerProfile> {
    const row = await db.prepare(`SELECT * FROM customers WHERE id = ?`).bind(customerId).first();
    if (!row) throw Errors.customerNotFound(customerId);
    if (row.type === 'SYSTEM') throw Errors.bankRecord(customerId);
    return mapRowToCustomer(row);
  }

  /**
   * Screen a name tied to a customer: their own, or that of an owner. A confirmed
   * match is refused service; a possible match or a politically exposed person
   * needs enhanced diligence. The rating is only ever raised.
   */
  async function screen(
    service: CustomerService,
    customer: CustomerProfile,
    name: string,
    context: 'CUSTOMER_ONBOARDING' | 'PERIODIC_REVIEW',
    subject: string,
    agentId?: string
  ): Promise<void> {
    const screening = await regulatory.screenName({ name, context, customer_id: customer.id });
    const isPep = screening.matches.some((m) => m.list_type === 'PEP');
    if (screening.status === 'CLEAR' && !isPep) return;

    const prohibited =
      screening.status === 'CONFIRMED_MATCH' || customer.risk_rating === 'PROHIBITED';
    await service.setRiskRating(
      customer.id,
      {
        risk_rating: prohibited ? 'PROHIBITED' : 'HIGH',
        reason: `${subject} screening ${screening.id}: ${screening.status}${isPep ? ', PEP match' : ''}`,
        pep_status: isPep || customer.pep_status,
      },
      agentId
    );
  }

  return {
    async createCustomer(request: CreateCustomerRequest, agentId?: string) {
      const customerId = generateCustomerId();
      const now = (await getNow(db)).toISOString();

      // Only the last four digits of a tax identifier are retained. The hash
      // supports duplicate detection without keeping the number itself.
      const taxIdLast4 = request.tax_id ? request.tax_id.slice(-4) : null;
      const taxIdHash = request.tax_id ? await hashToken(request.tax_id) : null;

      if (taxIdHash) {
        const duplicate = await db
          .prepare(`SELECT id FROM customers WHERE tax_id_hash = ?`)
          .bind(taxIdHash)
          .first();

        if (duplicate) {
          throw Errors.validationError({
            tax_id: [`A customer already exists with this tax identifier: ${duplicate.id}`],
          });
        }
      }

      await db
        .prepare(
          `INSERT INTO customers (
            id, type, name, email, status, kyc_status,
            legal_first_name, legal_middle_name, legal_last_name,
            date_of_birth, citizenship, occupation,
            entity_type, formation_date, formation_region, industry_code,
            phones, addresses,
            tax_id_last4, tax_id_hash, identification,
            cip_status, risk_rating, pep_status,
            created_at, updated_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
        )
        .bind(
          customerId,
          request.type,
          request.name,
          request.email ?? null,
          'ACTIVE',
          'PENDING',
          request.legal_first_name ?? null,
          request.legal_middle_name ?? null,
          request.legal_last_name ?? null,
          request.date_of_birth ?? null,
          request.citizenship ?? null,
          request.occupation ?? null,
          request.entity_type ?? null,
          request.formation_date ?? null,
          request.formation_region ?? null,
          request.industry_code ?? null,
          JSON.stringify(request.phones ?? []),
          JSON.stringify(request.addresses ?? []),
          taxIdLast4,
          taxIdHash,
          request.identification ? JSON.stringify(request.identification) : null,
          request.identification ? 'PENDING' : 'NOT_STARTED',
          'MEDIUM',
          0,
          now,
          now
        )
        .run();

      await recordRiskChange(db, customerId, null, 'MEDIUM', 'Initial rating on onboarding', agentId);

      const customer = await requireEditable(customerId);
      await screen(this, customer, request.name, 'CUSTOMER_ONBOARDING', 'Onboarding', agentId);

      const created = await this.getCustomer(customerId);
      if (!created) throw Errors.internalError('Customer creation did not persist');
      return created;
    },

    async getCustomer(customerId: string) {
      const row = await db
        .prepare(`SELECT * FROM customers WHERE id = ?`)
        .bind(customerId)
        .first();

      return row ? mapRowToCustomer(row) : null;
    },

    async listCustomers(options: ListCustomersOptions = {}) {
      const limit = Math.min(options.limit ?? 50, 200);
      let query = `SELECT * FROM customers WHERE ${options.scope?.on('customers.id') ?? '1'}`;
      const params: unknown[] = [...(options.scope?.params() ?? [])];

      if (options.q) {
        query += ` AND instr(lower(id || ' ' || name || ' ' || COALESCE(email, '')), lower(?))`;
        params.push(options.q);
      }
      if (options.type) {
        query += ` AND type = ?`;
        params.push(options.type);
      }
      if (options.status) {
        query += ` AND status = ?`;
        params.push(options.status);
      }
      if (options.risk_rating) {
        query += ` AND risk_rating = ?`;
        params.push(options.risk_rating);
      }
      if (options.cip_status) {
        query += ` AND cip_status = ?`;
        params.push(options.cip_status);
      }
      if (options.cursor) {
        query = applyCursor(query, params, options.cursor);
      }

      query += ` ORDER BY created_at DESC, id DESC LIMIT ?`;
      params.push(limit + 1);

      const result = await db.prepare(query).bind(...params).all();
      const customers = (result.results || []).map(mapRowToCustomer);

      let next_cursor: string | undefined;
      if (customers.length > limit) {
        customers.pop();
        next_cursor = encodeCursor(customers[customers.length - 1]);
      }

      return { customers, next_cursor };
    },

    async updateCustomer(customerId: string, request: UpdateCustomerRequest, agentId?: string) {
      const existing = await requireEditable(customerId);

      const updates: string[] = [];
      const params: unknown[] = [];

      if (request.name !== undefined) {
        updates.push('name = ?');
        params.push(request.name);
      }
      if (request.email !== undefined) {
        updates.push('email = ?');
        params.push(request.email);
      }
      if (request.occupation !== undefined) {
        updates.push('occupation = ?');
        params.push(request.occupation);
      }
      if (request.phones !== undefined) {
        updates.push('phones = ?');
        params.push(JSON.stringify(request.phones));
      }
      if (request.addresses !== undefined) {
        updates.push('addresses = ?');
        params.push(JSON.stringify(request.addresses));
      }
      if (request.status !== undefined) {
        updates.push('status = ?');
        params.push(request.status);
      }
      if (request.metadata !== undefined) {
        updates.push('metadata = ?');
        params.push(JSON.stringify(request.metadata));
      }

      if (updates.length === 0) return existing;

      updates.push('updated_at = ?');
      params.push((await getNow(db)).toISOString());
      params.push(customerId);

      await db
        .prepare(`UPDATE customers SET ${updates.join(', ')} WHERE id = ?`)
        .bind(...params)
        .run();

      if (request.name !== undefined && request.name !== existing.name) {
        await screen(this, existing, request.name, 'PERIODIC_REVIEW', 'Name change', agentId);
      }

      const updated = await this.getCustomer(customerId);
      if (!updated) throw Errors.customerNotFound(customerId);
      return updated;
    },

    async completeCip(customerId: string, request: CompleteCipRequest, agentId?: string) {
      await requireEditable(customerId);

      const now = (await getNow(db)).toISOString();
      const status: CipStatus = request.verified ? 'VERIFIED' : 'FAILED';

      await db
        .prepare(
          `UPDATE customers SET
            identification = ?,
            cip_status = ?,
            cip_verified_at = ?,
            kyc_status = ?,
            kyc_verified_at = ?,
            updated_at = ?
           WHERE id = ?`
        )
        .bind(
          JSON.stringify(request.identification),
          status,
          request.verified ? now : null,
          request.verified ? 'VERIFIED' : 'REJECTED',
          request.verified ? now : null,
          now,
          customerId
        )
        .run();

      await db
        .prepare(
          `INSERT INTO audit_logs (id, log_type, agent_id, customer_id, action, resource_type, resource_id, outcome, created_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`
        )
        .bind(
          generateLogId(),
          'COMPLIANCE',
          agentId ?? null,
          customerId,
          'CIP_COMPLETED',
          'CUSTOMER',
          customerId,
          request.verified ? 'SUCCESS' : 'FAILURE',
          now
        )
        .run();

      const updated = await this.getCustomer(customerId);
      if (!updated) throw Errors.customerNotFound(customerId);
      return updated;
    },

    async setRiskRating(customerId: string, request: SetRiskRatingRequest, agentId?: string) {
      const existing = await requireEditable(customerId);

      const now = (await getNow(db)).toISOString();

      await db
        .prepare(
          `UPDATE customers SET
            risk_rating = ?,
            risk_reviewed_at = ?,
            pep_status = ?,
            updated_at = ?
           WHERE id = ?`
        )
        .bind(
          request.risk_rating,
          now,
          request.pep_status === undefined ? (existing.pep_status ? 1 : 0) : request.pep_status ? 1 : 0,
          now,
          customerId
        )
        .run();

      await recordRiskChange(
        db,
        customerId,
        existing.risk_rating,
        request.risk_rating,
        request.reason,
        agentId
      );

      const updated = await this.getCustomer(customerId);
      if (!updated) throw Errors.customerNotFound(customerId);
      return updated;
    },

    async addBeneficialOwner(
      customerId: string,
      request: AddBeneficialOwnerRequest,
      agentId?: string
    ) {
      const customer = await this.getCustomer(customerId);
      if (!customer) throw Errors.customerNotFound(customerId);

      if (customer.type !== 'BUSINESS') {
        throw Errors.validationError({
          customer_id: ['Beneficial owners may only be recorded for business customers'],
        });
      }

      // Total disclosed ownership cannot exceed the whole entity.
      const existingOwners = await this.listBeneficialOwners(customerId);
      const disclosedBps = existingOwners
        .filter((o) => o.kind === 'OWNERSHIP')
        .reduce((sum, o) => sum + o.ownership_bps, 0);

      if (request.kind === 'OWNERSHIP' && disclosedBps + request.ownership_bps > 10000) {
        throw Errors.validationError({
          ownership_bps: [
            `Total disclosed ownership would reach ${disclosedBps + request.ownership_bps} bps, which exceeds 100%`,
          ],
        });
      }

      const ownerId = generateBeneficialOwnerId();
      const now = (await getNow(db)).toISOString();

      await db
        .prepare(
          `INSERT INTO beneficial_owners (
            id, customer_id, kind, legal_first_name, legal_last_name,
            date_of_birth, ownership_bps, title, tax_id_last4, address,
            verified, created_at, updated_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
        )
        .bind(
          ownerId,
          customerId,
          request.kind,
          request.legal_first_name,
          request.legal_last_name,
          request.date_of_birth,
          request.ownership_bps,
          request.title ?? null,
          request.tax_id ? request.tax_id.slice(-4) : null,
          request.address ? JSON.stringify(request.address) : null,
          0,
          now,
          now
        )
        .run();

      const ownerName = `${request.legal_first_name} ${request.legal_last_name}`;
      await screen(this, customer, ownerName, 'PERIODIC_REVIEW', 'Beneficial owner', agentId);

      const owners = await this.listBeneficialOwners(customerId);
      const created = owners.find((o) => o.id === ownerId);
      if (!created) throw Errors.internalError('Beneficial owner creation did not persist');
      return created;
    },

    async listBeneficialOwners(customerId: string) {
      const result = await db
        .prepare(`SELECT * FROM beneficial_owners WHERE customer_id = ? ORDER BY ownership_bps DESC`)
        .bind(customerId)
        .all();

      return (result.results || []).map(mapRowToBeneficialOwner);
    },

    async verifyBeneficialOwner(customerId: string, ownerId: string) {
      await db
        .prepare(
          `UPDATE beneficial_owners SET verified = 1, updated_at = ? WHERE id = ? AND customer_id = ?`
        )
        .bind((await getNow(db)).toISOString(), ownerId, customerId)
        .run();

      const owner = (await this.listBeneficialOwners(customerId)).find((o) => o.id === ownerId);
      if (!owner) {
        throw Errors.validationError({
          owner_id: ['Beneficial owner not found for this customer'],
        });
      }
      return owner;
    },

    async removeBeneficialOwner(customerId: string, ownerId: string) {
      const result = await db
        .prepare(`DELETE FROM beneficial_owners WHERE id = ? AND customer_id = ?`)
        .bind(ownerId, customerId)
        .run();

      if (!result.meta || result.meta.changes === 0) {
        throw Errors.validationError({
          owner_id: ['Beneficial owner not found for this customer'],
        });
      }
    },

    async checkBeneficialOwnership(customerId: string) {
      const customer = await this.getCustomer(customerId);
      if (!customer) throw Errors.customerNotFound(customerId);

      const owners = await this.listBeneficialOwners(customerId);
      const issues: string[] = [];

      const ownershipOwners = owners.filter((o) => o.kind === 'OWNERSHIP');
      const totalBps = ownershipOwners.reduce((sum, o) => sum + o.ownership_bps, 0);
      const hasControlPerson = owners.some((o) => o.kind === 'CONTROL');

      // The CDD rule asks for every individual at or above the threshold, plus
      // exactly one control person.
      const belowThreshold = ownershipOwners.filter(
        (o) => o.ownership_bps < BENEFICIAL_OWNERSHIP_THRESHOLD_BPS
      );
      if (belowThreshold.length > 0) {
        issues.push(
          `${belowThreshold.length} disclosed owner(s) hold less than the 25% threshold and need not be listed`
        );
      }

      if (!hasControlPerson) {
        issues.push('No control person has been identified');
      }

      if (ownershipOwners.length === 0) {
        issues.push('No beneficial owners disclosed');
      }

      const unverified = owners.filter((o) => !o.verified);
      if (unverified.length > 0) {
        issues.push(`${unverified.length} beneficial owner(s) have not been verified`);
      }

      return {
        complete: hasControlPerson && ownershipOwners.length > 0 && unverified.length === 0,
        total_ownership_bps: totalBps,
        has_control_person: hasControlPerson,
        owner_count: owners.length,
        issues,
      };
    },

    async isBarred(customerId: string) {
      const customer = await this.getCustomer(customerId);
      return !customer || customer.risk_rating === 'PROHIBITED' || customer.status !== 'ACTIVE';
    },

    async assertCanTransact(customerId: string) {
      const customer = await this.getCustomer(customerId);
      if (!customer) throw Errors.customerNotFound(customerId);

      if (customer.risk_rating === 'PROHIBITED') {
        throw Errors.transactionBlocked('Customer is rated prohibited');
      }

      if (customer.status !== 'ACTIVE') {
        throw Errors.transactionBlocked(`Customer is ${customer.status.toLowerCase()}`);
      }

      // System accounts are exempt from identity verification.
      if (customer.cip_status !== 'VERIFIED' && customer.cip_status !== 'EXEMPT') {
        throw Errors.cipRequired(customerId, customer.cip_status);
      }

      return customer;
    },
  };
}

/**
 * Append a rating change to the customer's risk history.
 */
async function recordRiskChange(
  db: D1Database,
  customerId: string,
  previous: RiskRating | null,
  next: RiskRating,
  reason: string,
  agentId?: string
): Promise<void> {
  await db
    .prepare(
      `INSERT INTO customer_risk_history (id, customer_id, previous_rating, new_rating, reason, changed_by, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?)`
    )
    .bind(
      generateLogId(),
      customerId,
      previous,
      next,
      reason,
      agentId ?? null,
      (await getNow(db)).toISOString()
    )
    .run();
}

function parseJsonArray<T>(value: unknown): T[] {
  if (!value || typeof value !== 'string') return [];
  try {
    const parsed = JSON.parse(value);
    return Array.isArray(parsed) ? (parsed as T[]) : [];
  } catch {
    return [];
  }
}

function mapRowToCustomer(row: Record<string, unknown>): CustomerProfile {
  return {
    id: row.id as string,
    type: row.type as CustomerType,
    status: row.status as CustomerStatus,
    name: row.name as string,

    legal_first_name: (row.legal_first_name as string) ?? undefined,
    legal_middle_name: (row.legal_middle_name as string) ?? undefined,
    legal_last_name: (row.legal_last_name as string) ?? undefined,
    date_of_birth: (row.date_of_birth as string) ?? undefined,
    citizenship: (row.citizenship as string) ?? undefined,
    occupation: (row.occupation as string) ?? undefined,

    entity_type: (row.entity_type as CustomerProfile['entity_type']) ?? undefined,
    formation_date: (row.formation_date as string) ?? undefined,
    formation_region: (row.formation_region as string) ?? undefined,
    industry_code: (row.industry_code as string) ?? undefined,

    email: (row.email as string) ?? undefined,
    phones: parseJsonArray<PhoneNumber>(row.phones),
    addresses: parseJsonArray<Address>(row.addresses),

    tax_id_last4: (row.tax_id_last4 as string) ?? undefined,
    identification: row.identification
      ? (JSON.parse(row.identification as string) as Identification)
      : undefined,
    cip_status: ((row.cip_status as CipStatus) ?? 'NOT_STARTED') as CipStatus,
    cip_verified_at: (row.cip_verified_at as string) ?? undefined,
    kyc_status: (row.kyc_status as CustomerProfile['kyc_status']) ?? 'PENDING',
    kyc_verified_at: (row.kyc_verified_at as string) ?? undefined,

    risk_rating: ((row.risk_rating as RiskRating) ?? 'MEDIUM') as RiskRating,
    risk_reviewed_at: (row.risk_reviewed_at as string) ?? undefined,
    pep_status: Boolean(row.pep_status),
    sanctions_screened_at: (row.sanctions_screened_at as string) ?? undefined,

    metadata: row.metadata ? JSON.parse(row.metadata as string) : undefined,
    created_at: row.created_at as string,
    updated_at: row.updated_at as string,
  };
}

function mapRowToBeneficialOwner(row: Record<string, unknown>): BeneficialOwner {
  return {
    id: row.id as string,
    customer_id: row.customer_id as string,
    kind: row.kind as BeneficialOwner['kind'],
    legal_first_name: row.legal_first_name as string,
    legal_last_name: row.legal_last_name as string,
    date_of_birth: row.date_of_birth as string,
    ownership_bps: row.ownership_bps as number,
    title: (row.title as string) ?? undefined,
    tax_id_last4: (row.tax_id_last4 as string) ?? undefined,
    address: row.address ? (JSON.parse(row.address as string) as Address) : undefined,
    verified: Boolean(row.verified),
    created_at: row.created_at as string,
    updated_at: row.updated_at as string,
  };
}
