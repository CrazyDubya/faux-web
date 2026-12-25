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
