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
