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
