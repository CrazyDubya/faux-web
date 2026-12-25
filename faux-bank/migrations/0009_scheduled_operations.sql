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

-- Sub-cent interest left over after a monthly posting, carried to the next.
ALTER TABLE accounts ADD COLUMN interest_carry_micros INTEGER NOT NULL DEFAULT 0;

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
