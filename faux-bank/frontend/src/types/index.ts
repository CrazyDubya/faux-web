/** Shapes returned by the FauxBank API. Amounts are whole cents. */

export type Currency = 'FXUSD' | 'FXEUR' | 'FXGBP'

export interface Amount {
  value: number
  currency: Currency
}

export type AccountType = 'CH' | 'SV' | 'MM' | 'CD' | 'LN' | 'MG' | 'CC' | 'LC' | 'MC' | 'TR' | 'ES' | 'OP'
export type AccountSegment = 'RETL' | 'COMM' | 'GOVT'
export type AccountStatus = 'ACTIVE' | 'FROZEN' | 'CLOSED' | 'PENDING'

export interface Account {
  id: string
  type: AccountType
  segment: AccountSegment
  status: AccountStatus
  owner_id: string
  /** Present in listings only. */
  owner_name?: string
  name?: string
  currency: Currency
  balances: { available: Amount; ledger: Amount; pending: Amount; held: Amount }
  overdraft_limit: number
  interest_rate_bps: number
  monthly_fee: number
  metadata?: { freeze_reason?: string }
  created_at: string
  updated_at: string
}

export interface Customer {
  id: string
  type: 'INDIVIDUAL' | 'BUSINESS' | 'AGENT' | 'SYSTEM'
  status: 'ACTIVE' | 'SUSPENDED' | 'CLOSED'
  name: string
  email?: string
  tax_id_last4?: string
  cip_status: string
  kyc_status: string
  risk_rating: 'LOW' | 'MEDIUM' | 'HIGH' | 'PROHIBITED'
  pep_status: boolean
  created_at: string
}

export interface Transaction {
  id: string
  type: string
  status: 'PENDING' | 'POSTED' | 'FAILED' | 'REVERSED'
  amount: Amount
  debit_account: string
  credit_account: string
  reference?: string
  memo?: string
  agent_id?: string
  created_at: string
}

export interface Statement {
  id: string
  period_start: string
  period_end: string
  opening_balance: Amount
  closing_balance: Amount
  total_credits: Amount
  total_debits: Amount
  interest_earned: Amount
  fees_charged: Amount
  transaction_count: number
}

export type AuthorizationStatus = 'PENDING' | 'APPROVED' | 'DECLINED' | 'CAPTURED' | 'VOIDED' | 'EXPIRED'

export interface Authorization {
  id: string
  merchant_account_id: string
  merchant_name?: string
  merchant_category_code?: string
  customer_account_id: string
  amount: Amount
  amount_captured: number
  status: AuthorizationStatus
  order_reference?: string
  created_at: string
  expires_at: string
  /** The latest capture, once there is one. */
  transaction_id?: string
}

export interface Settlement {
  id: string
  merchant_account_id: string
  settlement_date: string
  gross_sales: Amount
  refunds: Amount
  chargebacks: Amount
  fees: Amount
  net_amount: Amount
  transaction_count: number
}

export type AgentType =
  | 'ECOMMERCE_MERCHANT' | 'CUSTOMER_SERVICE' | 'TREASURY_MANAGEMENT'
  | 'ANALYTICS' | 'COMPLIANCE' | 'ADMIN'
export type AgentStatus = 'ACTIVE' | 'SUSPENDED' | 'REVOKED'

export interface Agent {
  id: string
  type: AgentType
  status: AgentStatus
  capabilities: string[]
  account_patterns?: string[]
  requests_per_minute: number
  transactions_per_minute: number
  daily_amount_limit: number
  single_transaction_limit: number
  created_at: string
  expires_at?: string
  last_active_at?: string
}

export interface AgentCredentials {
  agent_id: string
  token: string
  capabilities_granted: string[]
}

export type KycStatus = 'PENDING' | 'APPROVED' | 'REJECTED' | 'MORE_INFO_NEEDED' | 'EXPIRED'

export interface KycVerification {
  id: string
  customer_id: string
  customer_name: string
  verification_type: 'IDENTITY' | 'ADDRESS' | 'INCOME' | 'BUSINESS'
  status: KycStatus
  documents?: { type: string; reference: string }[]
  reviewed_by?: string
  review_notes?: string
  created_at: string
}

export type DisputeStatus =
  | 'OPEN' | 'EVIDENCE_NEEDED' | 'UNDER_REVIEW'
  | 'RESOLVED_CUSTOMER' | 'RESOLVED_MERCHANT' | 'ESCALATED'

export interface Dispute {
  id: string
  transaction_id: string
  customer_id: string
  customer_name: string
  account_id: string
  amount: Amount
  reason: string
  description?: string
  status: DisputeStatus
  provisional_credit_amount?: Amount
  resolution?: string
  respond_by: string
  metadata?: { evidence?: { evidence_type: string; description: string; submitted_at: string }[] }
  created_at: string
}

export interface FailureInjection {
  id: string
  network: string
  failure_type: string
  probability: number
  expires_at: string
}

export interface SimulatedTime {
  current_time: string
  real_time: string
  time_offset_seconds: number
}

export interface JobRun {
  id: string
  job_name: string
  business_date: string
  status: 'RUNNING' | 'COMPLETED' | 'FAILED' | 'SUPERSEDED'
  records_processed: number
  records_failed: number
  total_amount: number
  error?: string
}

interface DayTotals {
  transactions: number
  volume: number
}

export interface Summary {
  as_of: string
  accounts: { total: number; active: number; by_type: { type: AccountType; count: number }[] }
  today: DayTotals
  yesterday: DayTotals
  hourly: ({ hour: number } & DayTotals)[]
  pending_authorizations: number
  open_disputes: number
  pending_kyc: number
  active_agents: number
}

export interface Fee {
  key: string
  value: number
  description: string
  updated_by?: string
}

export interface ExchangeRate {
  base_currency: Currency
  quote_currency: Currency
  /** Scaled by 100,000,000. */
  mid_rate: number
  spread_bps: number
  source: string
  as_of: string
}

/** A page of a listing: the rows arrive under the listing's own name. */
export interface Page {
  total?: number
  next_cursor?: string
}
