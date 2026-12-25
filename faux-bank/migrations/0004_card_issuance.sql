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

-- Link authorizations back to the issued card that produced them. Existing
-- rows keep a NULL card_id: they were created before cards were modelled.
ALTER TABLE authorizations ADD COLUMN card_id TEXT REFERENCES cards(id);
ALTER TABLE authorizations ADD COLUMN merchant_category_code TEXT;

CREATE INDEX idx_authorizations_card ON authorizations(card_id);
