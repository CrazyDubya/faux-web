-- Customer identity: CIP records, contact details, risk rating and the
-- beneficial owners standing behind legal entity customers.

-- =============================================================================
-- EXTEND THE CUSTOMER RECORD
--
-- The base table carried only a display name and a KYC flag. These columns add
-- the identity attributes a Customer Identification Program must collect and
-- the risk attributes that drive ongoing due diligence.
-- =============================================================================

-- Individual identity
ALTER TABLE customers ADD COLUMN legal_first_name TEXT;
ALTER TABLE customers ADD COLUMN legal_middle_name TEXT;
ALTER TABLE customers ADD COLUMN legal_last_name TEXT;
ALTER TABLE customers ADD COLUMN date_of_birth TEXT;
ALTER TABLE customers ADD COLUMN citizenship TEXT;
ALTER TABLE customers ADD COLUMN occupation TEXT;

-- Legal entity identity
ALTER TABLE customers ADD COLUMN entity_type TEXT;
ALTER TABLE customers ADD COLUMN formation_date TEXT;
ALTER TABLE customers ADD COLUMN formation_region TEXT;
ALTER TABLE customers ADD COLUMN industry_code TEXT;

-- Contact details, stored as JSON arrays
ALTER TABLE customers ADD COLUMN phones TEXT;
ALTER TABLE customers ADD COLUMN addresses TEXT;

-- Identity verification. Only the last four digits of a tax identifier are
-- retained; the salted hash supports duplicate detection without storing the
-- number itself.
ALTER TABLE customers ADD COLUMN tax_id_last4 TEXT;
ALTER TABLE customers ADD COLUMN tax_id_hash TEXT;
ALTER TABLE customers ADD COLUMN identification TEXT;
ALTER TABLE customers ADD COLUMN cip_status TEXT NOT NULL DEFAULT 'NOT_STARTED';
ALTER TABLE customers ADD COLUMN cip_verified_at TEXT;

-- Anti-money-laundering risk posture
ALTER TABLE customers ADD COLUMN risk_rating TEXT NOT NULL DEFAULT 'MEDIUM';
ALTER TABLE customers ADD COLUMN risk_reviewed_at TEXT;
ALTER TABLE customers ADD COLUMN pep_status INTEGER NOT NULL DEFAULT 0;
ALTER TABLE customers ADD COLUMN sanctions_screened_at TEXT;

CREATE INDEX idx_customers_risk ON customers(risk_rating);
CREATE INDEX idx_customers_cip ON customers(cip_status);
CREATE INDEX idx_customers_tax_hash ON customers(tax_id_hash);

-- System customers are exempt from identity verification.
UPDATE customers SET cip_status = 'EXEMPT', risk_rating = 'LOW' WHERE type = 'SYSTEM';

-- Customers verified before CIP was tracked keep their verified standing.
UPDATE customers SET cip_status = 'VERIFIED', cip_verified_at = kyc_verified_at
WHERE type != 'SYSTEM' AND kyc_status = 'VERIFIED';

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
