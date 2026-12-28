# FauxBank Console

The console is a web page for running the bank by hand. Everything it shows comes from the API, and every button calls it. The screenshots use sample data in a local bank.

## Start it

```bash
# In faux-bank: the API, on port 8787
npm run db:migrate
npm run dev

# In faux-bank/frontend: the console, on port 5173
npm ci
npm run dev
```

## Connect

The console acts as an agent, so it needs an agent token. A development bank also offers to create an admin agent for you. The token stays in the browser until you disconnect.

![Connect](screenshots/connect.png)

## Dashboard

Figures for the simulated day so far, and the work waiting for someone. It refreshes every 30 seconds.

![Dashboard](screenshots/dashboard.png)

## Customers

Add individuals and businesses, and record their identity checks. New names are screened against the sanctions list. Money cannot leave the bank for a customer who has not been verified.

![Customers](screenshots/customers.png)

A customer's page has their accounts, risk rating and, for a business, the people who own and run it. A prohibited rating stops the customer's money from moving.

![One customer](screenshots/customer-detail.png)

## Accounts

Search, filter and open accounts.

![Accounts](screenshots/accounts.png)
![Opening an account](screenshots/accounts-open.png)

An account's page has its balances, history and statements, and lets you transfer money, take or pay out cash, and freeze or close it.

![One account](screenshots/account-detail.png)

## Transactions

The whole ledger, with search, filters and a CSV export of the page on screen.

![Transactions](screenshots/transactions.png)

## Transfers

Send or collect money by ACH, which settles on the next banking day once the end-of-day jobs run, or send a wire, which settles at once.

![ACH transfers](screenshots/transfers.png)

A wire to someone whose name resembles one on the sanctions list is held until you decide whether it is the same person.

![Wires](screenshots/wires.png)

## Cards

Issue debit, credit and prepaid cards. The full number is shown once, when the card is issued.

![Cards](screenshots/cards.png)

Each card has its own limits, PIN and places it works, and can be blocked or replaced.

![Managing a card](screenshots/card-manage.png)

## Loans

Price and create loans, take payments, quote a payoff, and manage escrow for tax and insurance.

![Loans](screenshots/loans.png)
![One loan](screenshots/loan-detail.png)

## Exchange

Get a price for a conversion, held for 90 seconds, and accept it.

![Exchange](screenshots/exchange.png)

## Merchant

Authorize, capture, void and refund card payments, raise chargebacks, and see daily settlements. A retail account ID can stand in for a card token.

![Merchant](screenshots/merchant.png)

## Agents

Register agents, set their limits and the accounts they can reach, and suspend or revoke them. Only an admin agent can open this page.

![Agents](screenshots/agents.png)

## Compliance

Review identity documents, and open and decide payment disputes. The simulation approves most submitted documents by itself after about a second.

![KYC reviews](screenshots/compliance.png)
![Disputes](screenshots/compliance-disputes.png)

## Regulatory

File the cash and suspicious activity reports that the end-of-day jobs raise, or report activity yourself. Names can be checked against the simulated sanctions list.

![Cash reports](screenshots/regulatory.png)
![Sanctions checks](screenshots/sanctions.png)

## Testing

Move the bank's clock forward, with or without the end-of-day jobs, run a single job, make a payment network fail, or reset the bank.

![Testing](screenshots/testing.png)
![End-of-day jobs](screenshots/testing-jobs.png)

## Settings

Change fees and exchange rates.

![Settings](screenshots/settings.png)

## On a phone

| Dashboard | Accounts |
|---|---|
| ![Dashboard on a phone](screenshots/dashboard-mobile.png) | ![Accounts on a phone](screenshots/accounts-mobile.png) |
