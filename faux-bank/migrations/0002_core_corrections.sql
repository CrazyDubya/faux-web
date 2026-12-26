-- Core corrections and expanded ledger vocabulary
--
-- 1. Repairs three seeded system accounts whose check digits did not match the
--    account-ID algorithm, which made them unreachable through the ledger.
-- 2. Widens the transaction type constraint to cover external transfers,
--    lending and treasury activity.
-- 3. Seeds the general-ledger accounts the new domains post against.

-- =============================================================================
-- 1. REPAIR SYSTEM ACCOUNT CHECK DIGITS
--
-- The account ID format is TYPE-SEGMENT-UNIQUE-CHECK, where CHECK is derived
-- from the preceding characters. Three of the four seeded system accounts
-- carried placeholder check digits ('BB', 'CC', 'DD') rather than computed
-- ones, so isValidAccountId() rejected them and any attempt to post fees or
-- interest against them failed. These updates substitute the correct digits.
-- =============================================================================

-- D1 enforces foreign keys; checks are deferred until this migration commits so
-- referenced rows can be renamed and the transactions table rebuilt.
PRAGMA defer_foreign_keys = on;

UPDATE transactions SET debit_account_id = 'CH-COMM-FEEINCOM-RC' WHERE debit_account_id = 'CH-COMM-FEEINCOM-BB';
UPDATE transactions SET credit_account_id = 'CH-COMM-FEEINCOM-RC' WHERE credit_account_id = 'CH-COMM-FEEINCOM-BB';
UPDATE transactions SET debit_account_id = 'CH-COMM-INTEREST-CO' WHERE debit_account_id = 'CH-COMM-INTEREST-CC';
UPDATE transactions SET credit_account_id = 'CH-COMM-INTEREST-CO' WHERE credit_account_id = 'CH-COMM-INTEREST-CC';
UPDATE transactions SET debit_account_id = 'CH-COMM-EXTERNAL-KS' WHERE debit_account_id = 'CH-COMM-EXTERNAL-DD';
UPDATE transactions SET credit_account_id = 'CH-COMM-EXTERNAL-KS' WHERE credit_account_id = 'CH-COMM-EXTERNAL-DD';

UPDATE authorizations SET merchant_account_id = 'CH-COMM-FEEINCOM-RC' WHERE merchant_account_id = 'CH-COMM-FEEINCOM-BB';
UPDATE authorizations SET customer_account_id = 'CH-COMM-FEEINCOM-RC' WHERE customer_account_id = 'CH-COMM-FEEINCOM-BB';

UPDATE accounts SET id = 'CH-COMM-FEEINCOM-RC' WHERE id = 'CH-COMM-FEEINCOM-BB';
UPDATE accounts SET id = 'CH-COMM-INTEREST-CO' WHERE id = 'CH-COMM-INTEREST-CC';
UPDATE accounts SET id = 'CH-COMM-EXTERNAL-KS' WHERE id = 'CH-COMM-EXTERNAL-DD';

-- =============================================================================
-- 2. WIDEN THE TRANSACTION TYPE CONSTRAINT
--
-- SQLite cannot alter a CHECK constraint in place, so the table is rebuilt.
-- Rows are parked and reloaded under the original name, rather than renaming a
-- replacement into place: only inserting the parents back clears the deferred
-- foreign key violations raised by dropping the table.
-- =============================================================================

CREATE TABLE transactions_parked AS SELECT * FROM transactions;

DROP TABLE transactions;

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

    debit_account_id TEXT NOT NULL,
    credit_account_id TEXT NOT NULL,

    amount INTEGER NOT NULL CHECK (amount > 0),
    currency TEXT NOT NULL DEFAULT 'FXUSD',

    reference TEXT,
    memo TEXT,
    idempotency_key TEXT UNIQUE,

    parent_transaction_id TEXT REFERENCES transactions(id),

    agent_id TEXT,
    session_id TEXT,

    metadata TEXT,
    created_at TEXT NOT NULL DEFAULT (datetime('now')),
    posted_at TEXT,

    risk_score REAL DEFAULT 0.0
);

INSERT INTO transactions (
    id, type, status, debit_account_id, credit_account_id, amount, currency,
    reference, memo, idempotency_key, parent_transaction_id, agent_id,
    session_id, metadata, created_at, posted_at, risk_score
)
SELECT
    id, type, status, debit_account_id, credit_account_id, amount, currency,
    reference, memo, idempotency_key, parent_transaction_id, agent_id,
    session_id, metadata, created_at, posted_at, risk_score
FROM transactions_parked;

DROP TABLE transactions_parked;

CREATE INDEX idx_transactions_debit ON transactions(debit_account_id);
CREATE INDEX idx_transactions_credit ON transactions(credit_account_id);
CREATE INDEX idx_transactions_status ON transactions(status);
CREATE INDEX idx_transactions_type ON transactions(type);
CREATE INDEX idx_transactions_created ON transactions(created_at);
CREATE INDEX idx_transactions_idempotency ON transactions(idempotency_key);

-- =============================================================================
-- 3. GENERAL LEDGER ACCOUNTS FOR THE NEW DOMAINS
--
-- Double-entry requires a counterparty for every posting. These operating
-- accounts absorb the bank's side of settlement, lending and treasury flows.
-- =============================================================================

INSERT INTO accounts (id, type, segment, owner_id, name, balance_available, balance_ledger, status) VALUES
    ('OP-COMM-ACHSETTL-ZG', 'OP', 'COMM', 'SYSTEM', 'ACH Settlement Account', 0, 0, 'ACTIVE'),
    ('OP-COMM-LOANPRIN-KS', 'OP', 'COMM', 'SYSTEM', 'Loan Principal Funding Account', 0, 0, 'ACTIVE'),
    ('OP-COMM-LOANINTR-CO', 'OP', 'COMM', 'SYSTEM', 'Loan Interest Income Account', 0, 0, 'ACTIVE'),
    ('OP-COMM-ESCROWPL-WY', 'OP', 'COMM', 'SYSTEM', 'Escrow Pool Account', 0, 0, 'ACTIVE'),
    ('OP-COMM-CHARGEOF-GQ', 'OP', 'COMM', 'SYSTEM', 'Charge-Off Account', 0, 0, 'ACTIVE'),
    ('OP-COMM-FXPOSUSD-NA', 'OP', 'COMM', 'SYSTEM', 'FX Position FXUSD', 0, 0, 'ACTIVE'),
    ('OP-COMM-FXPOSEUR-LM', 'OP', 'COMM', 'SYSTEM', 'FX Position FXEUR', 0, 0, 'ACTIVE'),
    ('OP-COMM-FXPOSGBP-YM', 'OP', 'COMM', 'SYSTEM', 'FX Position FXGBP', 0, 0, 'ACTIVE');

-- These accounts represent the bank's own position, or the outside world, and
-- legitimately run negative (interest expense, funds received from outside).
UPDATE accounts SET overdraft_limit = 1000000000000000
WHERE owner_id IN ('SYSTEM', 'EXTERNAL') AND id != 'CH-COMM-SEEDBANK-AA';

UPDATE accounts SET currency = 'FXEUR' WHERE id = 'OP-COMM-FXPOSEUR-LM';
UPDATE accounts SET currency = 'FXGBP' WHERE id = 'OP-COMM-FXPOSGBP-YM';

-- =============================================================================
-- 4. ADDITIONAL SYSTEM CONFIGURATION
-- =============================================================================

INSERT INTO system_config (key, value, value_type, category, description) VALUES
    ('ach_return_fee', '1500', 'INTEGER', 'FEES', 'ACH return fee in cents'),
    ('late_payment_fee', '3900', 'INTEGER', 'FEES', 'Loan late payment fee in cents'),
    ('merchant_discount_rate_bps', '290', 'INTEGER', 'FEES', 'Merchant discount rate in basis points'),
    ('merchant_per_transaction_fee', '30', 'INTEGER', 'FEES', 'Flat merchant fee per settled transaction in cents');
