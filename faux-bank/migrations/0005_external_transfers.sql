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
