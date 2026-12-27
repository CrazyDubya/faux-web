import { useState } from 'react'
import { Link, useParams } from 'react-router-dom'
import {
  ArrowDownLeft, ArrowLeft, ArrowUpRight, Banknote, Clock, FileText, Lock, Send, Snowflake, Sun, Wallet, XCircle,
} from 'lucide-react'
import { api } from '@/api/client'
import { PageHeader } from '@/components/layout/Header'
import {
  Alert, Badge, Button, Card, CardContent, Facts, FormModal, Input, Listing, PageLoader, Pager, Select, StatTile,
  StatusBadge, TableCell, TableRow, Tabs, TabsContent, TabsList, TabsTrigger,
} from '@/components/ui'
import { usePagedQuery, useQuery } from '@/hooks/useQuery'
import { ACCOUNT_TYPES } from '@/lib/accounts'
import { formatAmount, formatCents, formatDate, formatDateTime, humanize, toCents } from '@/lib/utils'
import type { Account, Customer, Page, Statement, Transaction } from '@/types'

type Dialog = 'transfer' | 'cash' | 'freeze' | 'unfreeze' | 'close' | 'statement'

export function AccountDetail() {
  const { accountId = '' } = useParams()
  const [dialog, setDialog] = useState<Dialog | null>(null)
  const { data: account, loading, error } = useQuery<Account>(`/accounts/${accountId}`)
  const { data: customer } = useQuery<Customer>(account && `/customers/${account.owner_id}`)

  const back = (
    <Link to="/accounts" className="mb-4 inline-flex items-center gap-1 text-sm text-slate-500 hover:text-purple-600">
      <ArrowLeft className="h-4 w-4" />
      All accounts
    </Link>
  )
  if (loading) return <PageLoader />
  if (!account) {
    return (
      <div>
        {back}
        <Alert variant="error" title="Could not load this account">{error}</Alert>
      </div>
    )
  }

  const { available, ledger, held } = account.balances
  const open = account.status === 'ACTIVE'

  return (
    <div className="space-y-6 animate-fade-in">
      <div>
        {back}
        <PageHeader
          title={account.name || `${ACCOUNT_TYPES[account.type]} account`}
          subtitle={`${account.id}${customer ? ` · ${customer.name}` : ''}`}
          actions={
            <div className="flex flex-wrap justify-end gap-2">
              {open && (
                <>
                  <Button onClick={() => setDialog('transfer')}><Send className="h-4 w-4" />Transfer</Button>
                  <Button variant="outline" onClick={() => setDialog('cash')}><Banknote className="h-4 w-4" />Cash</Button>
                  <Button variant="outline" onClick={() => setDialog('freeze')}><Snowflake className="h-4 w-4" />Freeze</Button>
                </>
              )}
              {account.status === 'FROZEN' && (
                <Button variant="outline" onClick={() => setDialog('unfreeze')}><Sun className="h-4 w-4" />Unfreeze</Button>
              )}
              {account.status !== 'CLOSED' && (
                <Button variant="outline" onClick={() => setDialog('close')}><XCircle className="h-4 w-4" />Close</Button>
              )}
            </div>
          }
        />
      </div>

      {account.status === 'FROZEN' && (
        <Alert variant="warning" title="Account frozen">
          No money can move in or out. Reason: {humanize(account.metadata?.freeze_reason ?? 'not recorded')}.
        </Alert>
      )}

      <div className="grid gap-4 md:grid-cols-2 lg:grid-cols-4">
        <StatTile label="Available" value={formatAmount(available)} icon={Wallet} note={account.overdraft_limit ? `Plus ${formatCents(account.overdraft_limit, account.currency)} overdraft` : undefined} />
        <StatTile label="Ledger balance" value={formatAmount(ledger)} icon={FileText} />
        <StatTile label="Held for cards" value={formatAmount(held)} icon={Lock} tone="warning" />
        <StatTile label="Interest rate" value={`${(account.interest_rate_bps / 100).toFixed(2)}%`} icon={Clock} note={account.monthly_fee ? `${formatCents(account.monthly_fee)} monthly fee` : 'No monthly fee'} />
      </div>

      <Tabs defaultValue="transactions">
        <TabsList>
          <TabsTrigger value="transactions">Transactions</TabsTrigger>
          <TabsTrigger value="statements">Statements</TabsTrigger>
          <TabsTrigger value="details">Details</TabsTrigger>
        </TabsList>
        <TabsContent value="transactions"><History accountId={account.id} /></TabsContent>
        <TabsContent value="statements"><Statements accountId={account.id} onCreate={() => setDialog('statement')} /></TabsContent>
        <TabsContent value="details">
          <Card>
            <CardContent className="grid gap-10 p-6 md:grid-cols-2">
              <Facts
                items={[
                  ['Account ID', <span className="font-mono">{account.id}</span>],
                  ['Type', ACCOUNT_TYPES[account.type]],
                  ['Segment', account.segment],
                  ['Currency', account.currency],
                  ['Status', <StatusBadge status={account.status} />],
                  ['Opened', `${formatDateTime(account.created_at)} UTC`],
                ]}
              />
              {customer && (
                <Facts
                  items={[
                    ['Customer', customer.name],
                    ['Customer ID', <span className="font-mono">{customer.id}</span>],
                    ['Email', customer.email ?? 'Not given'],
                    ['Identity', <StatusBadge status={customer.cip_status} />],
                    ['Risk rating', <StatusBadge status={customer.risk_rating} />],
                  ]}
                />
              )}
            </CardContent>
          </Card>
        </TabsContent>
      </Tabs>

      {dialog && <AccountDialog kind={dialog} account={account} onClose={() => setDialog(null)} />}
    </div>
  )
}

function History({ accountId }: { accountId: string }) {
  const { data, loading, error, page, onNext, onPrevious } = usePagedQuery<Page & { transactions: Transaction[] }>(
    '/transactions',
    { account_id: accountId, limit: '25' }
  )
  const transactions = data?.transactions ?? []
  return (
    <div className="space-y-4">
      <Listing
        columns={['Date', 'Description', 'Type', 'Other account', 'Amount>']}
        loading={loading}
        error={error}
        count={transactions.length}
        empty={{ title: 'No transactions yet' }}
      >
        {transactions.map((transaction) => {
          const out = transaction.debit_account === accountId
          const Arrow = out ? ArrowUpRight : ArrowDownLeft
          return (
            <TableRow key={transaction.id}>
              <TableCell className="whitespace-nowrap text-slate-500">{formatDateTime(transaction.created_at)}</TableCell>
              <TableCell>
                <p className="font-medium">{transaction.memo || humanize(transaction.type)}</p>
                <p className="font-mono text-xs text-slate-500">{transaction.id}</p>
              </TableCell>
              <TableCell><Badge variant="outline">{humanize(transaction.type)}</Badge></TableCell>
              <TableCell className="font-mono text-xs text-slate-600">{out ? transaction.credit_account : transaction.debit_account}</TableCell>
              <TableCell className={`whitespace-nowrap text-right font-medium tabular-nums ${out ? '' : 'text-success-600'}`}>
                <Arrow className="mr-1 inline h-4 w-4" aria-hidden />
                {out ? '-' : '+'}{formatAmount(transaction.amount)}
              </TableCell>
            </TableRow>
          )
        })}
      </Listing>
      <Pager page={page} shown={transactions.length} total={data?.total} noun="transactions" onNext={onNext} onPrevious={onPrevious} />
    </div>
  )
}

function Statements({ accountId, onCreate }: { accountId: string; onCreate: () => void }) {
  const { data, loading, error } = useQuery<{ statements: Statement[] }>(`/operations/statements?account_id=${accountId}`)
  const statements = data?.statements ?? []
  const create = <Button variant="outline" onClick={onCreate}><FileText className="h-4 w-4" />Generate statement</Button>
  return (
    <div className="space-y-4">
      {statements.length > 0 && <div className="flex justify-end">{create}</div>}
      <Listing
        columns={['Period', 'Opening>', 'Credits>', 'Debits>', 'Interest>', 'Fees>', 'Closing>']}
        loading={loading}
        error={error}
        count={statements.length}
        empty={{ title: 'No statements yet', description: 'Statements are issued at month end, or on request for any past period.', action: create }}
      >
        {statements.map((statement) => (
          <TableRow key={statement.id}>
            <TableCell>{formatDate(statement.period_start)} to {formatDate(statement.period_end)}</TableCell>
            {[statement.opening_balance, statement.total_credits, statement.total_debits, statement.interest_earned, statement.fees_charged, statement.closing_balance].map((amount, index) => (
              <TableCell key={index} className="text-right tabular-nums">{formatAmount(amount)}</TableCell>
            ))}
          </TableRow>
        ))}
      </Listing>
    </div>
  )
}

const FREEZE_REASONS = [
  { value: 'FRAUD_SUSPECTED', label: 'Suspected fraud' },
  { value: 'COMPLIANCE_HOLD', label: 'Compliance hold' },
  { value: 'CUSTOMER_REQUEST', label: 'Customer request' },
  { value: 'DECEASED', label: 'Customer deceased' },
]

function AccountDialog({ kind, account, onClose }: { kind: Dialog; account: Account; onClose: () => void }) {
  const path = `/accounts/${account.id}`
  const amountInput = <Input label={`Amount (${account.currency})`} name="amount" type="number" min="0.01" step="0.01" required />
  const amount = (value?: string) => ({ value: toCents(value ?? ''), currency: account.currency })

  switch (kind) {
    case 'transfer':
      return (
        <FormModal
          title="Transfer"
          description={`From ${account.id}. Available: ${formatAmount(account.balances.available)}`}
          submitLabel="Transfer"
          onClose={onClose}
          onSubmit={(value) =>
            api.post('/transactions', {
              type: 'TRANSFER',
              amount: amount(value('amount')),
              debit_account: account.id,
              credit_account: value('to'),
              memo: value('memo'),
            })
          }
        >
          <Input label="To account" name="to" placeholder="SV-RETL-XXXXXXXX-XX" className="font-mono" required />
          {amountInput}
          <Input label="Memo" name="memo" maxLength={255} />
        </FormModal>
      )
    case 'cash':
      return (
        <FormModal
          title="Cash at the counter"
          description="More than F$10,000 in a day is reported to the regulator"
          submitLabel="Record cash"
          onClose={onClose}
          onSubmit={(value) =>
            api.post('/transactions/cash', {
              account_id: account.id,
              type: value('type'),
              amount: amount(value('amount')),
              memo: value('memo'),
            })
          }
        >
          <Select label="Direction" name="type" options={[{ value: 'DEPOSIT', label: 'Deposit' }, { value: 'WITHDRAWAL', label: 'Withdrawal' }]} />
          {amountInput}
          <Input label="Memo" name="memo" maxLength={255} />
        </FormModal>
      )
    case 'freeze':
      return (
        <FormModal
          title="Freeze account"
          description="No money can move in or out until the freeze is lifted"
          submitLabel="Freeze account"
          danger
          onClose={onClose}
          onSubmit={(value) => api.post(`${path}/freeze`, { reason: value('reason') })}
        >
          <Select label="Reason" name="reason" options={FREEZE_REASONS} />
        </FormModal>
      )
    case 'unfreeze':
      return (
        <FormModal title="Lift the freeze?" submitLabel="Unfreeze account" onClose={onClose} onSubmit={() => api.post(`${path}/unfreeze`)}>
          <p className="text-sm text-slate-600">Money will be able to move in and out of {account.id} again.</p>
        </FormModal>
      )
    case 'close':
      return (
        <FormModal title="Close account" submitLabel="Close account" danger onClose={onClose} onSubmit={() => api.post(`${path}/close`)}>
          <p className="text-sm text-slate-600">
            This cannot be undone. The balance must be zero first; it is {formatAmount(account.balances.ledger)} now.
          </p>
        </FormModal>
      )
    case 'statement':
      return (
        <FormModal
          title="Generate statement"
          description="For any period that has already ended"
          submitLabel="Generate"
          onClose={onClose}
          onSubmit={(value) =>
            api.post('/operations/statements', {
              account_id: account.id,
              period_start: value('start'),
              period_end: value('end'),
            })
          }
        >
          <div className="grid grid-cols-2 gap-4">
            <Input label="First day" name="start" type="date" required />
            <Input label="Last day" name="end" type="date" required />
          </div>
        </FormModal>
      )
  }
}
