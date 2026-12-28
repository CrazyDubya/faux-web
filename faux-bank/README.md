# FauxBank

Autonomous Banking Simulation Platform for testing agentic e-commerce systems.

## Overview

FauxBank provides a full-service simulated banking platform that serves as the economic backbone for testing agentic e-commerce systems. It offers manipulation-resistant, audit-complete banking services using obviously-fake alpha-character account identifiers.

## Key Features

- **Complete Banking Simulation**: Full retail and commercial banking services
- **Manipulation Resistance**: Security through structural impossibility
- **Alpha-Only Account IDs**: Format `XX-XXXX-XXXXXXXX-XX` makes confusion with real accounts impossible
- **Double-Entry Ledger**: Every transaction debits one account and credits another
- **Agent-Based Access Control**: Registered agents with specific capabilities and rate limits
- **Compliance Simulation**: KYC, disputes, and regulatory workflows

## Account Types

| Code | Type                   | Segments        |
|------|------------------------|-----------------|
| CH   | Checking               | RETL, COMM, GOVT|
| SV   | Savings                | RETL, COMM      |
| MM   | Money Market           | RETL, COMM      |
| CD   | Certificate of Deposit | RETL, COMM      |
| LN   | Loan                   | RETL, COMM      |
| MG   | Mortgage               | RETL            |
| CC   | Credit Card            | RETL, COMM      |
| LC   | Line of Credit         | RETL, COMM      |
| MC   | Merchant Account       | COMM            |
| TR   | Trust Account          | RETL            |
| ES   | Escrow                 | COMM            |
| OP   | Operating Account      | COMM            |

## Quick Start

### Prerequisites

- Node.js 18+
- Wrangler CLI (`npm install -g wrangler`)

### Installation

```bash
npm install
```

### Database Setup

```bash
# Create local database
wrangler d1 create fauxbank-db --local

# Run migrations
npm run db:migrate
```

The schema is a single migration. A local database created before it was squashed
must be reset first: `rm -rf .wrangler/state`, then migrate again.

### Development

```bash
npm run dev
```

`npm run dev` sets `ENVIRONMENT` to `development`. There, and nowhere else, anyone can register an agent, use `/v1/testing` and pay with `CARD-{account ID}`.

### Deployment

`wrangler.toml` sets `ENVIRONMENT` to `production`. Put in your own D1 and KV IDs, then set two secrets:

```bash
wrangler secret put BOOTSTRAP_TOKEN  # sent as X-Bootstrap-Token to register the first ADMIN agent
wrangler secret put TESTING_SECRET   # optional; sent as X-Testing-Secret to reach /v1/testing
```

### Web Console

With the API running, `cd frontend && npm ci && npm run dev` starts a console for running the bank from a browser. See [the guide](docs/GUI_SHOWCASE.md).

### API Endpoints

#### Agent Registration (No Auth Required)

```bash
POST /v1/agents/register
{
  "agent_id": "my-test-agent",
  "agent_type": "ECOMMERCE_MERCHANT",
  "capabilities_requested": ["MERCHANT_PROCESSING", "BALANCE_READ"]
}
```

#### Create Account

```bash
POST /v1/accounts
Authorization: Bearer {agent_token}
{
  "type": "CH",
  "segment": "RETL",
  "owner_id": "CUST-EXAMPLE",
  "name": "My Checking Account",
  "initial_deposit": { "value": 100000, "currency": "FXUSD" }
}
```

#### Get Balance

```bash
GET /v1/accounts/{accountId}/balance
Authorization: Bearer {agent_token}
```

#### Post Transaction

```bash
POST /v1/transactions
Authorization: Bearer {agent_token}
{
  "type": "TRANSFER",
  "amount": { "value": 10000, "currency": "FXUSD" },
  "debit_account": "CH-RETL-SOURCACC-XX",
  "credit_account": "CH-RETL-DESTACC-YY",
  "memo": "Payment for services"
}
```

#### Card Authorization (Merchant)

```bash
POST /v1/commercial/merchant/authorize
Authorization: Bearer {agent_token}
{
  "merchant_account": "MC-COMM-MYMERCH-XX",
  "card_token": "CARD-CH-RETL-CUSTOMER-XX",
  "amount": { "value": 5000, "currency": "FXUSD" },
  "order_reference": "ORDER-123"
}
```

### Banking Services

| Area | Base path | Covers |
|------|-----------|--------|
| Customers | `/v1/customers` | Identity verification (CIP), risk rating, beneficial owners |
| Cards | `/v1/cards` | Issuance, activation, PIN, blocking, replacement, spend controls |
| Transfers | `/v1/transfers/ach`, `/v1/transfers/wire` | ACH batches and returns, wires with sanctions screening and recall |
| Loans | `/v1/loans` | Amortization, payments, escrow, payoff quotes, delinquency |
| FX | `/v1/fx` | Rates, quotes, conversions |
| Regulatory | `/v1/regulatory` | CTRs, SARs, sanctions screening |
| Operations | `/v1/operations` | End-of-day jobs, statements, merchant settlements |
| Teller cash | `POST /v1/transactions/cash` | Cash deposits and withdrawals, which feed CTRs |

Each area has its own capabilities (for example `CARD_ISSUE`, `LOAN_SERVICE`), granted at registration according to agent type. Agents registered before these existed must register again to receive them.

A customer must pass CIP (`POST /v1/customers/:id/cip`) before cards, loans, ACH or wires are available to them.

End-of-day processing runs from a daily cron trigger, which also catches up on any of the past seven days it missed or that had failed jobs. To exercise it without waiting, advance time with `run_jobs`.

### Limits

Each agent has a request limit and a transaction limit per minute, plus an amount limit per transaction and per day. A request over the limit gets a 429 with `Retry-After`. Refunds and chargebacks of a payment can never add up to more than it.

### Listings

`GET /v1/accounts`, `/v1/transactions`, `/v1/customers` and `/v1/commercial/merchant/authorizations` take `q`, `limit` and `cursor`, and return `next_cursor` while there is more. Results stay within the agent's scope.

### Agent Scope

`POST /v1/agents/:id/scope` limits an agent to account patterns, transaction types and amounts:

- An agent may only debit accounts in its scope. It may pay any account.
- It sees customers who have an account in its scope, or whom it onboarded, along with their verifications, screenings and reports. It can open accounts and loans only for them.
- The bank's own accounts match no pattern. Only an `ADMIN` agent can debit them, and none can freeze or close them.
- `FEE` and `ADJUSTMENT` entries are for `ADMIN` agents.
- Idempotency keys starting with `system:` are reserved for the bank.

### Disputes

A payment, transfer or card purchase can be disputed once. Refunds, chargebacks and dispute credits together never exceed it. A chargeback goes back to the merchant if the dispute is resolved in their favor.

## Currency

Amounts are specified in cents and default to FauxUSD (FXUSD). Accounts can also be opened in FXEUR or FXGBP and funded through the FX service (smallest currency unit):

- `100` = F$1.00
- `150000` = F$1,500.00

## Error Codes

| Code    | Category    | Description           |
|---------|-------------|-----------------------|
| FB-1001 | AUTH        | Invalid credentials   |
| FB-1002 | AUTH        | Token expired         |
| FB-1003 | AUTH        | Insufficient permissions |
| FB-1004 | AUTH        | Agent not found       |
| FB-2001 | ACCOUNT     | Account not found     |
| FB-2002 | ACCOUNT     | Account frozen        |
| FB-2003 | ACCOUNT     | Account closed        |
| FB-2004 | ACCOUNT     | Invalid account format|
| FB-3001 | TRANSACTION | Insufficient funds    |
| FB-3002 | TRANSACTION | Limit exceeded        |
| FB-3003 | TRANSACTION | Duplicate transaction |
| FB-3006 | TRANSACTION | FX rate unavailable   |
| FB-3007 | TRANSACTION | FX quote expired      |
| FB-4004 | COMPLIANCE  | Sanctions match       |
| FB-4006 | COMPLIANCE  | Identity verification required |
| FB-5001 | RATE_LIMIT  | Too many requests     |
| FB-6xxx | CARD        | Card errors           |
| FB-7xxx | TRANSFER    | ACH and wire errors   |
| FB-8xxx | LOAN        | Loan errors           |
| FB-9003 | SYSTEM      | Job already run       |
| FB-9004 | SYSTEM      | Record changed during the request; try again |

## Testing Features

### Failure Injection

```bash
POST /v1/testing/network/inject-failure
{
  "network": "FAUXVISA",
  "failure_type": "DECLINED",
  "probability": 0.1,
  "duration_seconds": 3600
}
```

### Time Advancement

```bash
POST /v1/testing/time/advance
{
  "advance_by": "P30D",  # Advance 30 days
  "run_jobs": true       # Run each day's end-of-day jobs (31 days at most)
}
```

### Environment Reset

```bash
POST /v1/testing/reset
{
  "preserve_agents": true,
  "seed_scenario": "RETAIL_DEMO"
}
```

## Architecture

- **Edge Runtime**: Cloudflare Workers
- **Database**: D1 (SQLite at edge)
- **Session Cache**: Workers KV
- **Per-Account Consistency**: Durable Objects
- **API Framework**: Hono

## Core Principles

1. **Artifacts Persist, Conversations Don't**: Ledger entries are authoritative
2. **Incapacity Over Policy**: Security through structural impossibility
3. **Claims Become Hypotheses**: All assertions verified against data
4. **Separation of Economic Authority**: Agents have limited, defined capabilities

## License

MIT
