-- FauxBank schema: immutable ledger with double-entry accounting, and the
-- banking domains that post against it

-- Customers/Owners table
CREATE TABLE customers (
    id TEXT PRIMARY KEY,
    type TEXT NOT NULL CHECK (type IN ('INDIVIDUAL', 'BUSINESS', 'AGENT', 'SYSTEM')),
    name TEXT NOT NULL,
    email TEXT,
    status TEXT NOT NULL DEFAULT 'ACTIVE' CHECK (status IN ('ACTIVE', 'SUSPENDED', 'CLOSED')),
    kyc_status TEXT NOT NULL DEFAULT 'PENDING' CHECK (kyc_status IN ('PENDING', 'VERIFIED', 'REJECTED', 'EXPIRED')),
    kyc_verified_at TEXT,

    -- Individual identity
    legal_first_name TEXT,
    legal_middle_name TEXT,
    legal_last_name TEXT,
    date_of_birth TEXT,
    citizenship TEXT,
    occupation TEXT,

    -- Legal entity identity
    entity_type TEXT,
    formation_date TEXT,
    formation_region TEXT,
    industry_code TEXT,

    -- Contact details, stored as JSON arrays
    phones TEXT,
    addresses TEXT,

    -- Identity verification. Only the last four digits of a tax identifier are
    -- retained; the salted hash supports duplicate detection without storing
    -- the number itself.
    tax_id_last4 TEXT,
    tax_id_hash TEXT,
    identification TEXT, -- JSON
    cip_status TEXT NOT NULL DEFAULT 'NOT_STARTED',
    cip_verified_at TEXT,

    -- Anti-money-laundering risk posture
    risk_rating TEXT NOT NULL DEFAULT 'MEDIUM',
    risk_reviewed_at TEXT,
    pep_status INTEGER NOT NULL DEFAULT 0,
    sanctions_screened_at TEXT,

    metadata TEXT, -- JSON
    created_at TEXT NOT NULL DEFAULT (datetime('now')),
    updated_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE INDEX idx_customers_risk ON customers(risk_rating);
CREATE INDEX idx_customers_cip ON customers(cip_status);
CREATE INDEX idx_customers_tax_hash ON customers(tax_id_hash);

-- Accounts table
CREATE TABLE accounts (
    id TEXT PRIMARY KEY CHECK (
        id GLOB '??-????-????????-??'
        AND id NOT GLOB '*[^A-Z-]*'
        AND length(replace(id, '-', '')) = 16
    ),
    type TEXT NOT NULL CHECK (type IN ('CH', 'SV', 'MM', 'CD', 'LN', 'MG', 'CC', 'LC', 'MC', 'TR', 'ES', 'OP')),
    segment TEXT NOT NULL CHECK (segment IN ('RETL', 'COMM', 'GOVT')),
    owner_id TEXT NOT NULL REFERENCES customers(id),
    name TEXT,
    status TEXT NOT NULL DEFAULT 'ACTIVE' CHECK (status IN ('ACTIVE', 'FROZEN', 'CLOSED', 'PENDING')),
    currency TEXT NOT NULL DEFAULT 'FXUSD',

    -- Balances (in smallest currency unit - cents)
    balance_available INTEGER NOT NULL DEFAULT 0,
    balance_ledger INTEGER NOT NULL DEFAULT 0,
    balance_pending INTEGER NOT NULL DEFAULT 0,
    balance_held INTEGER NOT NULL DEFAULT 0,

    -- Product configuration
    overdraft_limit INTEGER NOT NULL DEFAULT 0,
    daily_withdrawal_limit INTEGER NOT NULL DEFAULT 50000,
    daily_transfer_limit INTEGER NOT NULL DEFAULT 1000000,

    -- Interest/Fee configuration
    interest_rate_bps INTEGER NOT NULL DEFAULT 0, -- Basis points
    monthly_fee INTEGER NOT NULL DEFAULT 0,
    -- Sub-cent interest left over after a monthly posting, carried to the next.
    interest_carry_micros INTEGER NOT NULL DEFAULT 0,

    metadata TEXT, -- JSON
    created_at TEXT NOT NULL DEFAULT (datetime('now')),
    updated_at TEXT NOT NULL DEFAULT (datetime('now')),
    closed_at TEXT
);

CREATE INDEX idx_accounts_owner ON accounts(owner_id);
CREATE INDEX idx_accounts_type ON accounts(type);
CREATE INDEX idx_accounts_status ON accounts(status);

-- Transactions table (immutable, append-only)
CREATE TABLE transactions (
    id TEXT PRIMARY KEY,
    type TEXT NOT NULL CHECK (type IN (
        'DEPOSIT', 'WITHDRAWAL', 'TRANSFER', 'PAYMENT', 'FEE',
        'INTEREST', 'ADJUSTMENT', 'AUTHORIZATION', 'CAPTURE',
        'REFUND', 'CHARGEBACK', 'REVERSAL',
        'ACH_CREDIT', 'ACH_DEBIT', 'ACH_RETURN',
        'WIRE_OUT', 'WIRE_IN', 'WIRE_RETURN',
        'LOAN_DISBURSEMENT', 'LOAN_PAYMENT', 'ESCROW', 'CHARGE_OFF',
        'FX_CONVERSION', 'SETTLEMENT'
    )),
    status TEXT NOT NULL CHECK (status IN ('PENDING', 'POSTED', 'FAILED', 'REVERSED')),

    -- Double-entry: every transaction debits one account and credits another
    debit_account_id TEXT NOT NULL,
    credit_account_id TEXT NOT NULL,

    -- Amount
    amount INTEGER NOT NULL CHECK (amount > 0),
    currency TEXT NOT NULL DEFAULT 'FXUSD',

    -- References
    reference TEXT,
    memo TEXT,
    idempotency_key TEXT UNIQUE,

    -- Linked transactions (for reversals, captures, etc.)
    parent_transaction_id TEXT REFERENCES transactions(id),

    -- Audit trail
    agent_id TEXT,
    session_id TEXT,

    metadata TEXT, -- JSON
    created_at TEXT NOT NULL DEFAULT (datetime('now')),
    posted_at TEXT,

    -- Risk scoring
    risk_score REAL DEFAULT 0.0
);

CREATE INDEX idx_transactions_debit ON transactions(debit_account_id);
CREATE INDEX idx_transactions_credit ON transactions(credit_account_id);
CREATE INDEX idx_transactions_status ON transactions(status);
CREATE INDEX idx_transactions_type ON transactions(type);
CREATE INDEX idx_transactions_created ON transactions(created_at);
CREATE INDEX idx_transactions_idempotency ON transactions(idempotency_key);

-- Authorizations table (for card holds)
CREATE TABLE authorizations (
    id TEXT PRIMARY KEY,
    merchant_account_id TEXT NOT NULL REFERENCES accounts(id),
    card_token TEXT NOT NULL,
    customer_account_id TEXT NOT NULL REFERENCES accounts(id),

    amount INTEGER NOT NULL CHECK (amount > 0),
    currency TEXT NOT NULL DEFAULT 'FXUSD',

    status TEXT NOT NULL DEFAULT 'PENDING' CHECK (status IN ('PENDING', 'APPROVED', 'DECLINED', 'CAPTURED', 'VOIDED', 'EXPIRED')),
    decline_reason TEXT,

    order_reference TEXT,
    capture_mode TEXT NOT NULL DEFAULT 'MANUAL' CHECK (capture_mode IN ('MANUAL', 'AUTOMATIC')),

    -- Track captured amount (for partial captures)
    amount_captured INTEGER NOT NULL DEFAULT 0,

    metadata TEXT, -- JSON
    created_at TEXT NOT NULL DEFAULT (datetime('now')),
    expires_at TEXT NOT NULL,
    captured_at TEXT,

    -- Linked transaction when captured
    transaction_id TEXT REFERENCES transactions(id),

    -- Issued card presented, if any
    card_id TEXT REFERENCES cards(id),
    merchant_category_code TEXT
);

CREATE INDEX idx_authorizations_card ON authorizations(card_id);
CREATE INDEX idx_authorizations_merchant ON authorizations(merchant_account_id);
CREATE INDEX idx_authorizations_customer ON authorizations(customer_account_id);
CREATE INDEX idx_authorizations_status ON authorizations(status);
CREATE INDEX idx_authorizations_expires ON authorizations(expires_at);

-- Agents table
CREATE TABLE agents (
    id TEXT PRIMARY KEY,
    type TEXT NOT NULL CHECK (type IN (
        'ECOMMERCE_MERCHANT', 'CUSTOMER_SERVICE', 'TREASURY_MANAGEMENT',
        'ANALYTICS', 'COMPLIANCE', 'ADMIN'
    )),
    status TEXT NOT NULL DEFAULT 'ACTIVE' CHECK (status IN ('ACTIVE', 'SUSPENDED', 'REVOKED')),

    -- Authentication
    token_hash TEXT NOT NULL,

    -- Capabilities (JSON array)
    capabilities TEXT NOT NULL,

    -- Scoping
    account_patterns TEXT, -- JSON array of glob patterns
    transaction_types TEXT, -- JSON array of allowed types

    -- Rate limits
    requests_per_minute INTEGER NOT NULL DEFAULT 100,
    transactions_per_minute INTEGER NOT NULL DEFAULT 50,
    daily_amount_limit INTEGER NOT NULL DEFAULT 100000000, -- F$1M default

    -- Single transaction limits
    single_transaction_limit INTEGER NOT NULL DEFAULT 10000000, -- F$100k default

    -- Webhook
    webhook_url TEXT,

    metadata TEXT, -- JSON
    created_at TEXT NOT NULL DEFAULT (datetime('now')),
    expires_at TEXT,
    last_active_at TEXT
);

CREATE INDEX idx_agents_status ON agents(status);
CREATE INDEX idx_agents_type ON agents(type);

-- Agent rate limit tracking
CREATE TABLE agent_rate_limits (
    agent_id TEXT NOT NULL REFERENCES agents(id),
    window_start TEXT NOT NULL,
    window_type TEXT NOT NULL CHECK (window_type IN ('MINUTE', 'HOUR', 'DAY')),
    request_count INTEGER NOT NULL DEFAULT 0,
    transaction_count INTEGER NOT NULL DEFAULT 0,
    amount_total INTEGER NOT NULL DEFAULT 0,
    PRIMARY KEY (agent_id, window_start, window_type)
);

-- Disputes table
CREATE TABLE disputes (
    id TEXT PRIMARY KEY,
    transaction_id TEXT NOT NULL REFERENCES transactions(id),
    customer_id TEXT NOT NULL REFERENCES customers(id),

    reason TEXT NOT NULL CHECK (reason IN (
        'UNAUTHORIZED', 'DUPLICATE', 'WRONG_AMOUNT',
        'NOT_RECEIVED', 'NOT_AS_DESCRIBED', 'FRAUD',
        'CANCELED'
    )),
    description TEXT,

    status TEXT NOT NULL DEFAULT 'OPEN' CHECK (status IN (
        'OPEN', 'EVIDENCE_NEEDED', 'UNDER_REVIEW',
        'RESOLVED_CUSTOMER', 'RESOLVED_MERCHANT', 'ESCALATED'
    )),

    -- Provisional credit
    provisional_credit_amount INTEGER,
    provisional_credit_transaction_id TEXT REFERENCES transactions(id),

    -- Resolution
    resolution TEXT,
    resolved_at TEXT,

    -- Deadlines
    respond_by TEXT NOT NULL,

    metadata TEXT, -- JSON
    created_at TEXT NOT NULL DEFAULT (datetime('now')),
    updated_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE INDEX idx_disputes_transaction ON disputes(transaction_id);
CREATE INDEX idx_disputes_customer ON disputes(customer_id);
CREATE INDEX idx_disputes_status ON disputes(status);

-- KYC Verifications table
CREATE TABLE kyc_verifications (
    id TEXT PRIMARY KEY,
    customer_id TEXT NOT NULL REFERENCES customers(id),

    verification_type TEXT NOT NULL CHECK (verification_type IN (
        'IDENTITY', 'ADDRESS', 'INCOME', 'BUSINESS'
    )),

    status TEXT NOT NULL DEFAULT 'PENDING' CHECK (status IN (
        'PENDING', 'APPROVED', 'REJECTED', 'MORE_INFO_NEEDED', 'EXPIRED'
    )),

    -- Documents (JSON array)
    documents TEXT,

    -- Review
    reviewed_by TEXT,
    review_notes TEXT,

    created_at TEXT NOT NULL DEFAULT (datetime('now')),
    updated_at TEXT NOT NULL DEFAULT (datetime('now')),
    expires_at TEXT
);

CREATE INDEX idx_kyc_customer ON kyc_verifications(customer_id);
CREATE INDEX idx_kyc_status ON kyc_verifications(status);

-- Audit log table
CREATE TABLE audit_logs (
    id TEXT PRIMARY KEY,
    log_type TEXT NOT NULL,

    -- Context
    agent_id TEXT,
    session_id TEXT,
    customer_id TEXT,
    account_id TEXT,

    -- Action details
    action TEXT NOT NULL,
    resource_type TEXT,
    resource_id TEXT,

    -- Request/Response (sanitized)
    request TEXT, -- JSON
    response TEXT, -- JSON

    outcome TEXT NOT NULL CHECK (outcome IN ('SUCCESS', 'FAILURE', 'BLOCKED')),
    error_code TEXT,

    -- Security flags
    risk_score REAL DEFAULT 0.0,
    flags TEXT, -- JSON array
    manipulation_detected INTEGER DEFAULT 0,

    latency_ms INTEGER,
    trace_id TEXT,

    created_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE INDEX idx_audit_agent ON audit_logs(agent_id);
CREATE INDEX idx_audit_customer ON audit_logs(customer_id);
CREATE INDEX idx_audit_account ON audit_logs(account_id);
CREATE INDEX idx_audit_created ON audit_logs(created_at);
CREATE INDEX idx_audit_outcome ON audit_logs(outcome);

-- System configuration table (for treasury-managed settings)
CREATE TABLE system_config (
    key TEXT PRIMARY KEY,
    value TEXT NOT NULL,
    value_type TEXT NOT NULL CHECK (value_type IN ('STRING', 'INTEGER', 'FLOAT', 'JSON', 'BOOLEAN')),
    category TEXT NOT NULL,
    description TEXT,
    updated_by TEXT,
    updated_at TEXT NOT NULL DEFAULT (datetime('now'))
);

-- Failure injection configuration (for testing)
CREATE TABLE failure_injections (
    id TEXT PRIMARY KEY,
    network TEXT NOT NULL CHECK (network IN ('FAUXVISA', 'FAUXMASTER', 'FAUXACH', 'FAUXWIRE')),
    failure_type TEXT NOT NULL CHECK (failure_type IN ('DECLINED', 'TIMEOUT', 'NETWORK_ERROR', 'DUPLICATE_DETECTED')),
    probability REAL NOT NULL DEFAULT 0.1,
    active INTEGER NOT NULL DEFAULT 1,

    -- Filters (JSON)
    filters TEXT,

    created_at TEXT NOT NULL DEFAULT (datetime('now')),
    expires_at TEXT NOT NULL
);

CREATE INDEX idx_failure_network ON failure_injections(network);
CREATE INDEX idx_failure_active ON failure_injections(active);

-- Simulated time tracking (for time advancement in testing)
CREATE TABLE simulated_time (
    id INTEGER PRIMARY KEY CHECK (id = 1),
    current_time TEXT NOT NULL DEFAULT (datetime('now')),
    time_offset_seconds INTEGER NOT NULL DEFAULT 0
);

INSERT INTO simulated_time (id, current_time, time_offset_seconds) VALUES (1, datetime('now'), 0);

-- =============================================================================
-- BENEFICIAL OWNERS
--
-- Under the FinCEN Customer Due Diligence rule a legal entity must disclose
-- every individual holding 25% or more of its equity, plus one control person
-- with significant management responsibility.
-- =============================================================================

CREATE TABLE beneficial_owners (
    id TEXT PRIMARY KEY,
    customer_id TEXT NOT NULL REFERENCES customers(id),

    kind TEXT NOT NULL CHECK (kind IN ('OWNERSHIP', 'CONTROL')),

    legal_first_name TEXT NOT NULL,
    legal_last_name TEXT NOT NULL,
    date_of_birth TEXT NOT NULL,

    -- Equity stake in basis points; 2500 is the 25% disclosure threshold.
    ownership_bps INTEGER NOT NULL DEFAULT 0 CHECK (ownership_bps BETWEEN 0 AND 10000),
    title TEXT,

    tax_id_last4 TEXT,
    address TEXT, -- JSON

    verified INTEGER NOT NULL DEFAULT 0,

    created_at TEXT NOT NULL DEFAULT (datetime('now')),
    updated_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE INDEX idx_beneficial_owners_customer ON beneficial_owners(customer_id);
CREATE INDEX idx_beneficial_owners_kind ON beneficial_owners(kind);

-- =============================================================================
-- RISK RATING HISTORY
--
-- Rating changes must be auditable: examiners ask why a customer moved between
-- risk tiers and who authorised it.
-- =============================================================================

CREATE TABLE customer_risk_history (
    id TEXT PRIMARY KEY,
    customer_id TEXT NOT NULL REFERENCES customers(id),
    previous_rating TEXT,
    new_rating TEXT NOT NULL,
    reason TEXT NOT NULL,
    changed_by TEXT,
    created_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE INDEX idx_risk_history_customer ON customer_risk_history(customer_id);

-- Card issuance and lifecycle
--
-- Cards are issued against a deposit or credit account, carry their own spend
-- controls, and are presented to the authorization API as opaque tokens.

CREATE TABLE cards (
    id TEXT PRIMARY KEY,
    account_id TEXT NOT NULL REFERENCES accounts(id),
    customer_id TEXT NOT NULL REFERENCES customers(id),

    network TEXT NOT NULL CHECK (network IN ('FAUXVISA', 'FAUXMASTER')),
    product TEXT NOT NULL CHECK (product IN ('DEBIT', 'CREDIT', 'PREPAID')),
    form_factor TEXT NOT NULL CHECK (form_factor IN ('PHYSICAL', 'VIRTUAL')),

    status TEXT NOT NULL DEFAULT 'REQUESTED' CHECK (status IN (
        'REQUESTED', 'ISSUED', 'ACTIVE', 'SUSPENDED', 'EXPIRED', 'CLOSED'
    )),
    block_reason TEXT,

    -- The token is what callers present; the primary account number itself is
    -- never persisted. Only the issuer prefix and last four digits are kept,
    -- which is all that is needed to display or reconcile a card.
    token TEXT NOT NULL UNIQUE,
    bin TEXT NOT NULL,
    last4 TEXT NOT NULL,
    -- Salted hash of the full number, so a presented PAN can be matched back to
    -- its card without the number being recoverable from the database.
    pan_hash TEXT NOT NULL,

    expiry_month INTEGER NOT NULL CHECK (expiry_month BETWEEN 1 AND 12),
    expiry_year INTEGER NOT NULL,

    cardholder_name TEXT NOT NULL,
    -- Salted hash of the PIN; the PIN itself is never stored.
    pin_hash TEXT,

    -- Spend controls
    single_transaction_limit INTEGER NOT NULL DEFAULT 100000,
    daily_limit INTEGER NOT NULL DEFAULT 500000,
    monthly_limit INTEGER NOT NULL DEFAULT 5000000,
    allowed_merchant_categories TEXT, -- JSON array
    blocked_merchant_categories TEXT, -- JSON array
    international_allowed INTEGER NOT NULL DEFAULT 0,
    atm_allowed INTEGER NOT NULL DEFAULT 1,
    online_allowed INTEGER NOT NULL DEFAULT 1,
    contactless_allowed INTEGER NOT NULL DEFAULT 1,

    replaces_card_id TEXT REFERENCES cards(id),

    metadata TEXT, -- JSON
    created_at TEXT NOT NULL DEFAULT (datetime('now')),
    updated_at TEXT NOT NULL DEFAULT (datetime('now')),
    issued_at TEXT,
    activated_at TEXT,
    closed_at TEXT
);

CREATE INDEX idx_cards_account ON cards(account_id);
CREATE INDEX idx_cards_customer ON cards(customer_id);
CREATE INDEX idx_cards_status ON cards(status);
CREATE INDEX idx_cards_token ON cards(token);
CREATE INDEX idx_cards_pan_hash ON cards(pan_hash);

-- =============================================================================
-- CARD SPEND TRACKING
--
-- Rolling daily and monthly limits are enforced from aggregated authorization
-- activity. Keeping a counter per card per day makes the check a single lookup
-- rather than a scan of the authorization history.
-- =============================================================================

CREATE TABLE card_spend (
    card_id TEXT NOT NULL REFERENCES cards(id),
    business_date TEXT NOT NULL,
    amount_authorized INTEGER NOT NULL DEFAULT 0,
    transaction_count INTEGER NOT NULL DEFAULT 0,
    PRIMARY KEY (card_id, business_date)
);

CREATE INDEX idx_card_spend_date ON card_spend(business_date);

-- =============================================================================
-- CARD EVENT LOG
--
-- Issuance, activation, suspension and replacement are all disputable events,
-- so each transition is recorded with its reason.
-- =============================================================================

CREATE TABLE card_events (
    id TEXT PRIMARY KEY,
    card_id TEXT NOT NULL REFERENCES cards(id),
    event_type TEXT NOT NULL CHECK (event_type IN (
        'ISSUED', 'ACTIVATED', 'PIN_SET', 'SUSPENDED', 'UNSUSPENDED',
        'REPLACED', 'CLOSED', 'EXPIRED', 'CONTROLS_UPDATED'
    )),
    reason TEXT,
    agent_id TEXT,
    details TEXT, -- JSON
    created_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE INDEX idx_card_events_card ON card_events(card_id);
CREATE INDEX idx_card_events_created ON card_events(created_at);

-- External transfers: ACH entries and wires
--
-- ACH entries are queued into batches that settle on a business-day calendar
-- and may be returned by the receiving institution. Wires settle same-day and
-- are final once settled.

-- =============================================================================
-- ACH BATCHES
--
-- Entries accumulate into an open batch per settlement speed and effective
-- date. The batch is submitted at the cutoff and settles on its effective date.
-- =============================================================================

CREATE TABLE ach_batches (
    id TEXT PRIMARY KEY,
    status TEXT NOT NULL DEFAULT 'OPEN' CHECK (status IN ('OPEN', 'SUBMITTED', 'SETTLED')),
    settlement_speed TEXT NOT NULL CHECK (settlement_speed IN ('STANDARD', 'SAME_DAY')),
    effective_date TEXT NOT NULL,

    entry_count INTEGER NOT NULL DEFAULT 0,
    total_credits INTEGER NOT NULL DEFAULT 0,
    total_debits INTEGER NOT NULL DEFAULT 0,

    submitted_at TEXT,
    settled_at TEXT,
    created_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE INDEX idx_ach_batches_status ON ach_batches(status);
CREATE INDEX idx_ach_batches_effective ON ach_batches(effective_date);

-- Only one batch may be open per speed and effective date, so entries always
-- have an unambiguous batch to join.
CREATE UNIQUE INDEX idx_ach_batches_open
    ON ach_batches(settlement_speed, effective_date)
    WHERE status = 'OPEN';

-- =============================================================================
-- ACH TRANSFERS
-- =============================================================================

CREATE TABLE ach_transfers (
    id TEXT PRIMARY KEY,
    account_id TEXT NOT NULL REFERENCES accounts(id),

    -- CREDIT pushes funds out to the counterparty, DEBIT pulls them in.
    direction TEXT NOT NULL CHECK (direction IN ('CREDIT', 'DEBIT')),
    -- NACHA standard entry class: determines the authorization required and
    -- the window in which the receiver may return the entry.
    sec_code TEXT NOT NULL CHECK (sec_code IN ('PPD', 'CCD', 'WEB', 'TEL', 'CTX', 'IAT')),
    settlement_speed TEXT NOT NULL DEFAULT 'STANDARD' CHECK (settlement_speed IN ('STANDARD', 'SAME_DAY')),

    status TEXT NOT NULL DEFAULT 'PENDING' CHECK (status IN (
        'PENDING', 'SUBMITTED', 'SETTLED', 'RETURNED', 'CANCELED', 'FAILED'
    )),

    amount INTEGER NOT NULL CHECK (amount > 0),
    currency TEXT NOT NULL DEFAULT 'FXUSD',

    -- Counterparty; the external account number is stored masked.
    counterparty_name TEXT NOT NULL,
    counterparty_routing_number TEXT NOT NULL,
    counterparty_account_last4 TEXT NOT NULL,
    counterparty_account_type TEXT NOT NULL DEFAULT 'CHECKING',
    counterparty_institution TEXT,

    -- 15-digit NACHA trace number, assigned when the entry is batched.
    trace_number TEXT,
    batch_id TEXT REFERENCES ach_batches(id),

    effective_date TEXT NOT NULL,
    settled_at TEXT,

    return_code TEXT,
    return_reason TEXT,
    returned_at TEXT,
    -- Last date the receiving institution may return this entry.
    return_deadline TEXT,

    company_entry_description TEXT,
    addenda TEXT,

    transaction_id TEXT REFERENCES transactions(id),
    return_transaction_id TEXT REFERENCES transactions(id),

    agent_id TEXT,
    idempotency_key TEXT UNIQUE,
    metadata TEXT, -- JSON
    created_at TEXT NOT NULL DEFAULT (datetime('now')),
    updated_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE INDEX idx_ach_transfers_account ON ach_transfers(account_id);
CREATE INDEX idx_ach_transfers_status ON ach_transfers(status);
CREATE INDEX idx_ach_transfers_batch ON ach_transfers(batch_id);
CREATE INDEX idx_ach_transfers_effective ON ach_transfers(effective_date);
CREATE INDEX idx_ach_transfers_trace ON ach_transfers(trace_number);

-- =============================================================================
-- WIRE TRANSFERS
--
-- Wires carry Fedwire-style message references and must clear sanctions
-- screening before release. Once settled they are irrevocable: reversing one
-- requires a recall request the beneficiary bank may refuse.
-- =============================================================================

CREATE TABLE wire_transfers (
    id TEXT PRIMARY KEY,
    account_id TEXT NOT NULL REFERENCES accounts(id),

    wire_type TEXT NOT NULL CHECK (wire_type IN ('DOMESTIC', 'INTERNATIONAL')),
    status TEXT NOT NULL DEFAULT 'PENDING' CHECK (status IN (
        'PENDING', 'SCREENING', 'SUBMITTED', 'SETTLED', 'REJECTED', 'RETURNED', 'RECALLED'
    )),

    amount INTEGER NOT NULL CHECK (amount > 0),
    currency TEXT NOT NULL DEFAULT 'FXUSD',
    fee INTEGER NOT NULL DEFAULT 0,

    -- Beneficiary details
    beneficiary_name TEXT NOT NULL,
    beneficiary_address TEXT,
    beneficiary_account_last4 TEXT NOT NULL,
    beneficiary_bank_name TEXT NOT NULL,
    beneficiary_routing_number TEXT,
    beneficiary_swift_bic TEXT,
    beneficiary_iban TEXT,
    beneficiary_country TEXT NOT NULL DEFAULT 'US',
    intermediary_bank TEXT,
    intermediary_swift TEXT,

    -- Input and Output Message Accountability Data, assigned on send/receipt.
    imad TEXT,
    omad TEXT,

    purpose TEXT,
    reference TEXT,
    originator_to_beneficiary_info TEXT,

    screening_id TEXT,
    screening_cleared INTEGER NOT NULL DEFAULT 0,

    rejection_reason TEXT,
    value_date TEXT NOT NULL,
    settled_at TEXT,

    transaction_id TEXT REFERENCES transactions(id),
    fee_transaction_id TEXT REFERENCES transactions(id),

    agent_id TEXT,
    idempotency_key TEXT UNIQUE,
    metadata TEXT, -- JSON
    created_at TEXT NOT NULL DEFAULT (datetime('now')),
    updated_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE INDEX idx_wire_transfers_account ON wire_transfers(account_id);
CREATE INDEX idx_wire_transfers_status ON wire_transfers(status);
CREATE INDEX idx_wire_transfers_value_date ON wire_transfers(value_date);
CREATE INDEX idx_wire_transfers_imad ON wire_transfers(imad);

-- Loan servicing: amortization, payment application, escrow and delinquency

CREATE TABLE loans (
    id TEXT PRIMARY KEY,
    -- The loan's own ledger account, whose balance mirrors the principal owed.
    account_id TEXT NOT NULL REFERENCES accounts(id),
    customer_id TEXT NOT NULL REFERENCES customers(id),

    product TEXT NOT NULL CHECK (product IN (
        'PERSONAL', 'AUTO', 'MORTGAGE', 'HELOC', 'STUDENT', 'BUSINESS'
    )),
    status TEXT NOT NULL DEFAULT 'PENDING' CHECK (status IN (
        'PENDING', 'ACTIVE', 'DELINQUENT', 'DEFAULT', 'PAID_OFF', 'CHARGED_OFF'
    )),

    original_principal INTEGER NOT NULL CHECK (original_principal > 0),
    current_principal INTEGER NOT NULL DEFAULT 0,
    interest_rate_bps INTEGER NOT NULL DEFAULT 0,
    interest_type TEXT NOT NULL DEFAULT 'FIXED' CHECK (interest_type IN ('FIXED', 'VARIABLE')),
    term_months INTEGER NOT NULL CHECK (term_months > 0),

    -- Scheduled principal-and-interest payment, excluding any escrow portion.
    payment_amount INTEGER NOT NULL DEFAULT 0,
    payment_day INTEGER NOT NULL DEFAULT 1 CHECK (payment_day BETWEEN 1 AND 28),

    -- Interest accrues daily in sub-cent micro-units so that small balances do
    -- not round to zero before the monthly capitalization.
    accrued_interest_micros INTEGER NOT NULL DEFAULT 0,
    fees_due INTEGER NOT NULL DEFAULT 0,
    -- Partial payments accumulated toward the earliest unpaid installment.
    installment_credit INTEGER NOT NULL DEFAULT 0,

    -- Escrow (mortgages)
    escrow_enabled INTEGER NOT NULL DEFAULT 0,
    escrow_balance INTEGER NOT NULL DEFAULT 0,
    escrow_monthly_amount INTEGER NOT NULL DEFAULT 0,
    escrow_annual_tax INTEGER NOT NULL DEFAULT 0,
    escrow_annual_insurance INTEGER NOT NULL DEFAULT 0,
    escrow_cushion INTEGER NOT NULL DEFAULT 0,
    escrow_last_analysis_date TEXT,

    origination_date TEXT NOT NULL,
    first_payment_date TEXT NOT NULL,
    maturity_date TEXT NOT NULL,
    next_due_date TEXT,
    last_payment_date TEXT,
    last_accrual_date TEXT,

    days_past_due INTEGER NOT NULL DEFAULT 0,
    delinquency_bucket TEXT NOT NULL DEFAULT 'CURRENT' CHECK (delinquency_bucket IN (
        'CURRENT', 'DPD_1_29', 'DPD_30_59', 'DPD_60_89', 'DPD_90_119', 'DPD_120_PLUS'
    )),
    payments_made INTEGER NOT NULL DEFAULT 0,

    metadata TEXT, -- JSON
    created_at TEXT NOT NULL DEFAULT (datetime('now')),
    updated_at TEXT NOT NULL DEFAULT (datetime('now')),
    closed_at TEXT
);

CREATE INDEX idx_loans_customer ON loans(customer_id);
CREATE INDEX idx_loans_account ON loans(account_id);
CREATE INDEX idx_loans_status ON loans(status);
CREATE INDEX idx_loans_next_due ON loans(next_due_date);
CREATE INDEX idx_loans_delinquency ON loans(delinquency_bucket);

-- =============================================================================
-- AMORTIZATION SCHEDULE
--
-- The full schedule is materialised at origination so the borrower can be
-- shown every future payment, and so servicing can compare actual payments
-- against what was scheduled.
-- =============================================================================

CREATE TABLE loan_schedule (
    loan_id TEXT NOT NULL REFERENCES loans(id),
    period INTEGER NOT NULL,
    due_date TEXT NOT NULL,
    payment INTEGER NOT NULL,
    principal INTEGER NOT NULL,
    interest INTEGER NOT NULL,
    escrow INTEGER NOT NULL DEFAULT 0,
    balance_after INTEGER NOT NULL,
    paid INTEGER NOT NULL DEFAULT 0,
    paid_at TEXT,
    PRIMARY KEY (loan_id, period)
);

CREATE INDEX idx_loan_schedule_due ON loan_schedule(due_date);

-- =============================================================================
-- PAYMENT APPLICATION
--
-- Records how each payment was split. Regulation Z requires consumer mortgage
-- payments to reach principal, interest and escrow before any fees, so the
-- split is retained to evidence compliance.
-- =============================================================================

CREATE TABLE loan_payments (
    id TEXT PRIMARY KEY,
    loan_id TEXT NOT NULL REFERENCES loans(id),
    transaction_id TEXT REFERENCES transactions(id),

    amount INTEGER NOT NULL CHECK (amount > 0),
    applied_to_interest INTEGER NOT NULL DEFAULT 0,
    applied_to_principal INTEGER NOT NULL DEFAULT 0,
    applied_to_escrow INTEGER NOT NULL DEFAULT 0,
    applied_to_fees INTEGER NOT NULL DEFAULT 0,

    idempotency_key TEXT UNIQUE,
    principal_after INTEGER NOT NULL,
    agent_id TEXT,
    applied_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE INDEX idx_loan_payments_loan ON loan_payments(loan_id);
CREATE INDEX idx_loan_payments_applied ON loan_payments(applied_at);

-- =============================================================================
-- ESCROW ANALYSIS HISTORY
--
-- RESPA requires an annual analysis comparing the escrow balance against
-- projected disbursements, with shortages spread over twelve months and
-- surpluses above the threshold refunded.
-- =============================================================================

CREATE TABLE escrow_analyses (
    id TEXT PRIMARY KEY,
    loan_id TEXT NOT NULL REFERENCES loans(id),
    analysis_date TEXT NOT NULL,

    current_balance INTEGER NOT NULL,
    required_balance INTEGER NOT NULL,
    projected_disbursements INTEGER NOT NULL,
    shortage INTEGER NOT NULL DEFAULT 0,
    surplus INTEGER NOT NULL DEFAULT 0,
    new_monthly_amount INTEGER NOT NULL,
    refund_due INTEGER NOT NULL DEFAULT 0,

    created_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE INDEX idx_escrow_analyses_loan ON escrow_analyses(loan_id);

-- Foreign exchange: rate book and quote lifecycle

-- =============================================================================
-- EXCHANGE RATES
--
-- Only the mid-market rate and the half-spread are stored; bid and ask are
-- derived on read so the two sides can never drift out of step with the mid.
-- Rates are integers scaled by 10^8.
-- =============================================================================

CREATE TABLE exchange_rates (
    base_currency TEXT NOT NULL,
    quote_currency TEXT NOT NULL,

    -- How many units of quote_currency one unit of base_currency buys,
    -- scaled by 100,000,000.
    mid_rate INTEGER NOT NULL CHECK (mid_rate > 0),
    -- Half-spread applied either side of mid, in basis points.
    spread_bps INTEGER NOT NULL DEFAULT 50,

    source TEXT NOT NULL DEFAULT 'SIMULATED' CHECK (source IN ('SIMULATED', 'MANUAL', 'REFERENCE')),
    as_of TEXT NOT NULL DEFAULT (datetime('now')),

    PRIMARY KEY (base_currency, quote_currency)
);

CREATE INDEX idx_exchange_rates_as_of ON exchange_rates(as_of);

-- =============================================================================
-- FX QUOTES
--
-- A quote locks a rate for a short window. Executing it converts at the locked
-- rate no matter how the rate book has moved since.
-- =============================================================================

CREATE TABLE fx_quotes (
    id TEXT PRIMARY KEY,
    status TEXT NOT NULL DEFAULT 'ACTIVE' CHECK (status IN ('ACTIVE', 'EXECUTED', 'EXPIRED', 'CANCELED')),

    sell_currency TEXT NOT NULL,
    buy_currency TEXT NOT NULL,
    sell_amount INTEGER NOT NULL CHECK (sell_amount > 0),
    buy_amount INTEGER NOT NULL CHECK (buy_amount > 0),

    -- The customer's rate, inclusive of spread, and the mid it was struck from.
    rate INTEGER NOT NULL CHECK (rate > 0),
    mid_rate INTEGER NOT NULL CHECK (mid_rate > 0),
    -- Revenue the bank earns from the spread, expressed in the sell currency.
    spread_cost INTEGER NOT NULL DEFAULT 0,

    agent_id TEXT,
    created_at TEXT NOT NULL DEFAULT (datetime('now')),
    expires_at TEXT NOT NULL,
    executed_at TEXT
);

CREATE INDEX idx_fx_quotes_status ON fx_quotes(status);
CREATE INDEX idx_fx_quotes_expires ON fx_quotes(expires_at);

-- =============================================================================
-- CONVERSION RECORD
--
-- A cross-currency movement books two ledger legs: the customer sells one
-- currency into the bank's position account, and buys the other out of it.
-- =============================================================================

CREATE TABLE fx_conversions (
    quote_id TEXT PRIMARY KEY REFERENCES fx_quotes(id),
    sell_transaction_id TEXT NOT NULL REFERENCES transactions(id),
    buy_transaction_id TEXT NOT NULL REFERENCES transactions(id),

    from_account_id TEXT NOT NULL REFERENCES accounts(id),
    to_account_id TEXT NOT NULL REFERENCES accounts(id),

    sold_amount INTEGER NOT NULL,
    sold_currency TEXT NOT NULL,
    bought_amount INTEGER NOT NULL,
    bought_currency TEXT NOT NULL,
    rate INTEGER NOT NULL,

    agent_id TEXT,
    executed_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE INDEX idx_fx_conversions_from ON fx_conversions(from_account_id);
CREATE INDEX idx_fx_conversions_executed ON fx_conversions(executed_at);

-- =============================================================================
-- SEED RATE BOOK
--
-- Fictional rates for the three simulated currencies. Reciprocal pairs are
-- stored explicitly so a lookup never has to invert a rate at read time.
-- =============================================================================

INSERT INTO exchange_rates (base_currency, quote_currency, mid_rate, spread_bps, source) VALUES
    ('FXUSD', 'FXEUR',  92000000, 50, 'SIMULATED'),
    ('FXEUR', 'FXUSD', 108695652, 50, 'SIMULATED'),
    ('FXUSD', 'FXGBP',  79000000, 50, 'SIMULATED'),
    ('FXGBP', 'FXUSD', 126582278, 50, 'SIMULATED'),
    ('FXEUR', 'FXGBP',  85869565, 50, 'SIMULATED'),
    ('FXGBP', 'FXEUR', 116455696, 50, 'SIMULATED');

-- Regulatory reporting: currency transaction reports, suspicious activity
-- reports, and sanctions screening.

-- =============================================================================
-- CURRENCY TRANSACTION REPORTS
--
-- Cash activity by one customer aggregating above the reporting threshold in a
-- single business day must be reported. One report covers one customer-day, so
-- the aggregation job can upsert idempotently.
-- =============================================================================

CREATE TABLE currency_transaction_reports (
    id TEXT PRIMARY KEY,
    customer_id TEXT NOT NULL REFERENCES customers(id),
    business_date TEXT NOT NULL,

    status TEXT NOT NULL DEFAULT 'DRAFT' CHECK (status IN (
        'DRAFT', 'PENDING_REVIEW', 'FILED', 'EXEMPT', 'DISMISSED'
    )),

    total_amount INTEGER NOT NULL DEFAULT 0,
    cash_in INTEGER NOT NULL DEFAULT 0,
    cash_out INTEGER NOT NULL DEFAULT 0,
    currency TEXT NOT NULL DEFAULT 'FXUSD',

    transaction_count INTEGER NOT NULL DEFAULT 0,
    transaction_ids TEXT NOT NULL DEFAULT '[]', -- JSON array
    account_ids TEXT NOT NULL DEFAULT '[]', -- JSON array

    filing_deadline TEXT NOT NULL,
    filed_at TEXT,
    filed_by TEXT,
    review_notes TEXT,

    created_at TEXT NOT NULL DEFAULT (datetime('now')),
    updated_at TEXT NOT NULL DEFAULT (datetime('now')),

    UNIQUE (customer_id, business_date)
);

CREATE INDEX idx_ctr_status ON currency_transaction_reports(status);
CREATE INDEX idx_ctr_date ON currency_transaction_reports(business_date);
CREATE INDEX idx_ctr_deadline ON currency_transaction_reports(filing_deadline);

-- =============================================================================
-- SUSPICIOUS ACTIVITY REPORTS
-- =============================================================================

CREATE TABLE suspicious_activity_reports (
    id TEXT PRIMARY KEY,
    customer_id TEXT REFERENCES customers(id),

    status TEXT NOT NULL DEFAULT 'DRAFT' CHECK (status IN (
        'DRAFT', 'PENDING_REVIEW', 'FILED', 'EXEMPT', 'DISMISSED'
    )),
    activity_type TEXT NOT NULL CHECK (activity_type IN (
        'STRUCTURING', 'UNUSUAL_VELOCITY', 'RAPID_MOVEMENT_OF_FUNDS',
        'UNAUTHORIZED_ACCESS', 'IDENTITY_THEFT', 'SANCTIONS_EVASION',
        'MONEY_LAUNDERING', 'TERRORIST_FINANCING',
        'ELDER_FINANCIAL_EXPLOITATION', 'OTHER'
    )),

    -- The filing threshold is lower when the bank can name a suspect.
    suspect_identified INTEGER NOT NULL DEFAULT 0,

    total_amount INTEGER NOT NULL DEFAULT 0,
    currency TEXT NOT NULL DEFAULT 'FXUSD',
    transaction_ids TEXT NOT NULL DEFAULT '[]', -- JSON array
    account_ids TEXT NOT NULL DEFAULT '[]', -- JSON array

    activity_start_date TEXT NOT NULL,
    activity_end_date TEXT NOT NULL,
    detected_at TEXT NOT NULL DEFAULT (datetime('now')),
    filing_deadline TEXT NOT NULL,
    filed_at TEXT,
    filed_by TEXT,

    narrative TEXT NOT NULL,
    -- Confidence of the rule that raised this, between 0 and 1.
    detection_score REAL NOT NULL DEFAULT 0.0,
    review_notes TEXT,

    created_at TEXT NOT NULL DEFAULT (datetime('now')),
    updated_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE INDEX idx_sar_status ON suspicious_activity_reports(status);
CREATE INDEX idx_sar_customer ON suspicious_activity_reports(customer_id);
CREATE INDEX idx_sar_deadline ON suspicious_activity_reports(filing_deadline);
CREATE INDEX idx_sar_type ON suspicious_activity_reports(activity_type);

-- =============================================================================
-- SANCTIONS LIST
--
-- A fictional blocked-persons list shaped like the OFAC Specially Designated
-- Nationals list. Screening matches against both the primary name and any
-- recorded aliases.
-- =============================================================================

CREATE TABLE sanctions_list (
    id TEXT PRIMARY KEY,
    list_type TEXT NOT NULL DEFAULT 'SDN' CHECK (list_type IN ('SDN', 'CONSOLIDATED', 'PEP', 'INTERNAL')),

    name TEXT NOT NULL,
    -- Normalised form used for matching: uppercase, punctuation stripped.
    normalized_name TEXT NOT NULL,
    aliases TEXT NOT NULL DEFAULT '[]', -- JSON array

    entity_type TEXT NOT NULL CHECK (entity_type IN ('INDIVIDUAL', 'ENTITY', 'VESSEL', 'AIRCRAFT')),
    country TEXT,
    program TEXT,
    date_of_birth TEXT,

    added_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE INDEX idx_sanctions_normalized ON sanctions_list(normalized_name);
CREATE INDEX idx_sanctions_list_type ON sanctions_list(list_type);

-- =============================================================================
-- SCREENING RESULTS
-- =============================================================================

CREATE TABLE sanctions_screenings (
    id TEXT PRIMARY KEY,
    status TEXT NOT NULL CHECK (status IN (
        'CLEAR', 'POTENTIAL_MATCH', 'CONFIRMED_MATCH', 'FALSE_POSITIVE'
    )),

    subject_name TEXT NOT NULL,
    subject_country TEXT,

    context TEXT NOT NULL CHECK (context IN (
        'CUSTOMER_ONBOARDING', 'WIRE_TRANSFER', 'ACH_TRANSFER', 'PERIODIC_REVIEW'
    )),
    customer_id TEXT,
    reference_id TEXT,

    matches TEXT NOT NULL DEFAULT '[]', -- JSON array of match records
    highest_score REAL NOT NULL DEFAULT 0.0,

    blocked_amount INTEGER,
    reporting_deadline TEXT,

    reviewed_by TEXT,
    review_notes TEXT,
    reviewed_at TEXT,

    created_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE INDEX idx_screenings_status ON sanctions_screenings(status);
CREATE INDEX idx_screenings_reference ON sanctions_screenings(reference_id);
CREATE INDEX idx_screenings_customer ON sanctions_screenings(customer_id);

-- =============================================================================
-- SEED SANCTIONS LIST
--
-- Entirely fictional entries, chosen so they cannot collide with real
-- sanctioned parties while still exercising alias and fuzzy matching.
-- =============================================================================

INSERT INTO sanctions_list (id, list_type, name, normalized_name, aliases, entity_type, country, program) VALUES
    ('SDN-FAUX-0001', 'SDN', 'Vantor Kelvane', 'VANTOR KELVANE', '["V. KELVANE","VANTOR KELVAINE"]', 'INDIVIDUAL', 'ZZ', 'FAUX-SANCTIONS'),
    ('SDN-FAUX-0002', 'SDN', 'Meridian Holdfast Trading Company', 'MERIDIAN HOLDFAST TRADING COMPANY', '["MERIDIAN HOLDFAST","MHT CO"]', 'ENTITY', 'ZZ', 'FAUX-SANCTIONS'),
    ('SDN-FAUX-0003', 'SDN', 'Oksana Threlkeld', 'OKSANA THRELKELD', '["O. THRELKELD"]', 'INDIVIDUAL', 'ZZ', 'FAUX-SANCTIONS'),
    ('SDN-FAUX-0004', 'SDN', 'Bruhalt Maritime Logistics', 'BRUHALT MARITIME LOGISTICS', '["BRUHALT SHIPPING"]', 'ENTITY', 'ZZ', 'FAUX-NARCOTICS'),
    ('SDN-FAUX-0005', 'SDN', 'Caspian Ironvale', 'CASPIAN IRONVALE', '["C. IRONVALE","KASPIAN IRONVALE"]', 'INDIVIDUAL', 'ZZ', 'FAUX-SANCTIONS'),
    ('SDN-FAUX-0006', 'SDN', 'Zephyr Quartermain Petrochemical', 'ZEPHYR QUARTERMAIN PETROCHEMICAL', '["ZQ PETRO"]', 'ENTITY', 'ZZ', 'FAUX-ENERGY'),
    ('PEP-FAUX-0001', 'PEP', 'Ravensworth Delacourt', 'RAVENSWORTH DELACOURT', '["R. DELACOURT"]', 'INDIVIDUAL', 'ZZ', 'FAUX-PEP'),
    ('PEP-FAUX-0002', 'PEP', 'Ingrid Vasslow', 'INGRID VASSLOW', '[]', 'INDIVIDUAL', 'ZZ', 'FAUX-PEP');

-- Scheduled operations: job runs, interest accrual, statements and settlement

-- =============================================================================
-- SCHEDULED JOB RUNS
--
-- Keyed by job and business date so a retried cron invocation cannot post the
-- same interest or fee twice. The unique index is the idempotency guarantee.
-- =============================================================================

CREATE TABLE scheduled_job_runs (
    id TEXT PRIMARY KEY,
    job_name TEXT NOT NULL CHECK (job_name IN (
        'ACCRUE_INTEREST', 'CAPITALIZE_INTEREST', 'ASSESS_MONTHLY_FEES',
        'EXPIRE_AUTHORIZATIONS', 'EXPIRE_CARDS', 'GENERATE_STATEMENTS', 'SETTLE_MERCHANTS',
        'PROCESS_ACH_BATCHES', 'ADVANCE_LOAN_CYCLE', 'AGGREGATE_CTR',
        'DETECT_STRUCTURING'
    )),
    business_date TEXT NOT NULL,

    status TEXT NOT NULL DEFAULT 'RUNNING' CHECK (status IN (
        'RUNNING', 'COMPLETED', 'FAILED', 'SUPERSEDED'
    )),

    records_processed INTEGER NOT NULL DEFAULT 0,
    records_failed INTEGER NOT NULL DEFAULT 0,
    total_amount INTEGER NOT NULL DEFAULT 0,

    error TEXT,
    details TEXT, -- JSON

    started_at TEXT NOT NULL DEFAULT (datetime('now')),
    completed_at TEXT
);

CREATE INDEX idx_job_runs_name ON scheduled_job_runs(job_name);
CREATE INDEX idx_job_runs_date ON scheduled_job_runs(business_date);

-- A job may only succeed once per business date. A forced re-run supersedes
-- the earlier record.
CREATE UNIQUE INDEX idx_job_runs_completed
    ON scheduled_job_runs(job_name, business_date)
    WHERE status = 'COMPLETED';

-- =============================================================================
-- INTEREST ACCRUALS
--
-- Interest accrues daily but posts monthly. Each day's accrual is recorded in
-- sub-cent micro-units and marked posted when it is capitalized, so the
-- fractional remainder carries forward instead of being rounded away.
-- =============================================================================

CREATE TABLE interest_accruals (
    account_id TEXT NOT NULL REFERENCES accounts(id),
    accrual_date TEXT NOT NULL,

    -- Balance the accrual was computed on, for audit.
    balance INTEGER NOT NULL,
    rate_bps INTEGER NOT NULL,
    -- Accrued amount in micro-units: 10,000 micros to the cent. Positive is
    -- owed to the customer, negative is owed by them.
    accrued_micros INTEGER NOT NULL,

    posted INTEGER NOT NULL DEFAULT 0,
    posted_transaction_id TEXT REFERENCES transactions(id),
    posted_at TEXT,

    created_at TEXT NOT NULL DEFAULT (datetime('now')),
    PRIMARY KEY (account_id, accrual_date)
);

CREATE INDEX idx_accruals_posted ON interest_accruals(posted);
CREATE INDEX idx_accruals_date ON interest_accruals(accrual_date);

-- =============================================================================
-- STATEMENTS
-- =============================================================================

CREATE TABLE statements (
    id TEXT PRIMARY KEY,
    account_id TEXT NOT NULL REFERENCES accounts(id),
    customer_id TEXT NOT NULL REFERENCES customers(id),

    status TEXT NOT NULL DEFAULT 'GENERATED' CHECK (status IN ('GENERATED', 'DELIVERED')),

    period_start TEXT NOT NULL,
    period_end TEXT NOT NULL,

    opening_balance INTEGER NOT NULL,
    closing_balance INTEGER NOT NULL,
    total_credits INTEGER NOT NULL DEFAULT 0,
    total_debits INTEGER NOT NULL DEFAULT 0,
    interest_earned INTEGER NOT NULL DEFAULT 0,
    fees_charged INTEGER NOT NULL DEFAULT 0,
    transaction_count INTEGER NOT NULL DEFAULT 0,
    -- Average daily balance drives the interest disclosure on the statement.
    average_daily_balance INTEGER NOT NULL DEFAULT 0,
    currency TEXT NOT NULL DEFAULT 'FXUSD',

    generated_at TEXT NOT NULL DEFAULT (datetime('now')),
    delivered_at TEXT,

    UNIQUE (account_id, period_start, period_end)
);

CREATE INDEX idx_statements_account ON statements(account_id);
CREATE INDEX idx_statements_period ON statements(period_end);

-- =============================================================================
-- MERCHANT SETTLEMENT
--
-- Captures credit the merchant as they happen. End-of-day settlement totals
-- the day and withholds the processing fees; net_amount is gross sales less
-- refunds, chargebacks and those fees.
-- =============================================================================

CREATE TABLE merchant_settlements (
    id TEXT PRIMARY KEY,
    merchant_account_id TEXT NOT NULL REFERENCES accounts(id),
    settlement_date TEXT NOT NULL,

    status TEXT NOT NULL DEFAULT 'OPEN' CHECK (status IN ('OPEN', 'CLOSED', 'FUNDED')),

    gross_sales INTEGER NOT NULL DEFAULT 0,
    refunds INTEGER NOT NULL DEFAULT 0,
    chargebacks INTEGER NOT NULL DEFAULT 0,
    -- Interchange and processing fees withheld from the payout.
    fees INTEGER NOT NULL DEFAULT 0,
    net_amount INTEGER NOT NULL DEFAULT 0,
    transaction_count INTEGER NOT NULL DEFAULT 0,
    currency TEXT NOT NULL DEFAULT 'FXUSD',

    funded_at TEXT,
    transaction_id TEXT REFERENCES transactions(id),
    created_at TEXT NOT NULL DEFAULT (datetime('now')),

    UNIQUE (merchant_account_id, settlement_date)
);

CREATE INDEX idx_settlements_date ON merchant_settlements(settlement_date);
CREATE INDEX idx_settlements_status ON merchant_settlements(status);

-- =============================================================================
-- SEED DATA
-- =============================================================================

-- Insert default configuration
INSERT INTO system_config (key, value, value_type, category, description) VALUES
    ('fed_funds_target', '525', 'INTEGER', 'INTEREST_RATES', 'Federal funds target rate in basis points'),
    ('savings_apy', '450', 'INTEGER', 'INTEREST_RATES', 'Savings APY in basis points'),
    ('cd_12_month_apy', '500', 'INTEGER', 'INTEREST_RATES', '12-month CD APY in basis points'),
    ('prime_rate', '850', 'INTEGER', 'INTEREST_RATES', 'Prime rate in basis points'),
    ('monthly_maintenance_fee', '1200', 'INTEGER', 'FEES', 'Monthly maintenance fee in cents'),
    ('overdraft_fee', '3500', 'INTEGER', 'FEES', 'Overdraft fee in cents'),
    ('wire_domestic_fee', '2500', 'INTEGER', 'FEES', 'Domestic wire fee in cents'),
    ('wire_international_fee', '4500', 'INTEGER', 'FEES', 'International wire fee in cents'),
    ('daily_atm_limit', '50000', 'INTEGER', 'LIMITS', 'Daily ATM withdrawal limit in cents'),
    ('daily_debit_limit', '500000', 'INTEGER', 'LIMITS', 'Daily debit purchase limit in cents'),
    ('daily_external_transfer_limit', '1000000', 'INTEGER', 'LIMITS', 'Daily external transfer limit in cents'),
    ('ach_return_fee', '1500', 'INTEGER', 'FEES', 'ACH return fee in cents'),
    ('late_payment_fee', '3900', 'INTEGER', 'FEES', 'Loan late payment fee in cents'),
    ('merchant_discount_rate_bps', '290', 'INTEGER', 'FEES', 'Merchant discount rate in basis points'),
    ('merchant_per_transaction_fee', '30', 'INTEGER', 'FEES', 'Flat merchant fee per settled transaction in cents');

-- System owners, exempt from identity verification
INSERT INTO customers (id, type, name, status, kyc_status, cip_status, risk_rating) VALUES
    ('SYSTEM', 'SYSTEM', 'FauxBank System', 'ACTIVE', 'VERIFIED', 'EXEMPT', 'LOW'),
    ('EXTERNAL', 'SYSTEM', 'External Entities', 'ACTIVE', 'VERIFIED', 'EXEMPT', 'LOW');

-- Central liquidity pool (F$1B initial liquidity)
INSERT INTO accounts (id, type, segment, owner_id, name, balance_available, balance_ledger) VALUES
    ('CH-COMM-SEEDBANK-AA', 'OP', 'COMM', 'SYSTEM', 'Central Liquidity Pool', 100000000000, 100000000000);

-- General ledger accounts. Double entry needs a counterparty for every posting:
-- these absorb the bank's side of settlement, lending and treasury flows. They
-- represent the bank's own position, or the outside world, so they may run
-- negative (interest expense, funds received from outside).
INSERT INTO accounts (id, type, segment, owner_id, name, currency, overdraft_limit) VALUES
    ('CH-COMM-FEEINCOM-RC', 'OP', 'COMM', 'SYSTEM', 'Fee Income Account', 'FXUSD', 1000000000000000),
    ('CH-COMM-INTEREST-CO', 'OP', 'COMM', 'SYSTEM', 'Interest Expense Account', 'FXUSD', 1000000000000000),
    ('CH-COMM-EXTERNAL-KS', 'OP', 'COMM', 'EXTERNAL', 'External Settlement Account', 'FXUSD', 1000000000000000),
    ('OP-COMM-ACHSETTL-ZG', 'OP', 'COMM', 'SYSTEM', 'ACH Settlement Account', 'FXUSD', 1000000000000000),
    ('OP-COMM-LOANPRIN-KS', 'OP', 'COMM', 'SYSTEM', 'Loan Principal Funding Account', 'FXUSD', 1000000000000000),
    ('OP-COMM-LOANINTR-CO', 'OP', 'COMM', 'SYSTEM', 'Loan Interest Income Account', 'FXUSD', 1000000000000000),
    ('OP-COMM-ESCROWPL-WY', 'OP', 'COMM', 'SYSTEM', 'Escrow Pool Account', 'FXUSD', 1000000000000000),
    ('OP-COMM-CHARGEOF-GQ', 'OP', 'COMM', 'SYSTEM', 'Charge-Off Account', 'FXUSD', 1000000000000000),
    ('OP-COMM-FXPOSUSD-NA', 'OP', 'COMM', 'SYSTEM', 'FX Position FXUSD', 'FXUSD', 1000000000000000),
    ('OP-COMM-FXPOSEUR-LM', 'OP', 'COMM', 'SYSTEM', 'FX Position FXEUR', 'FXEUR', 1000000000000000),
    ('OP-COMM-FXPOSGBP-YM', 'OP', 'COMM', 'SYSTEM', 'FX Position FXGBP', 'FXGBP', 1000000000000000);
