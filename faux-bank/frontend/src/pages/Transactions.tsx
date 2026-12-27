import { useState } from 'react'
import { Link } from 'react-router-dom'
import { ArrowLeftRight, Download, ListFilter, Plus, TrendingUp } from 'lucide-react'
import { api } from '@/api/client'
import { PageHeader } from '@/components/layout/Header'
import {
  Badge, Button, Filters, FormModal, Input, Listing, Pager, SearchInput, Select, StatTile, StatusBadge, TableCell, TableRow,
} from '@/components/ui'
import { useDebounced, usePagedQuery, useQuery } from '@/hooks/useQuery'
import { CURRENCY_OPTIONS } from '@/lib/accounts'
import { downloadCsv, formatAmount, formatCents, formatDateTime, humanize, toCents } from '@/lib/utils'
import type { Page, Summary, Transaction } from '@/types'

const TYPES = [
  'DEPOSIT', 'WITHDRAWAL', 'TRANSFER', 'PAYMENT', 'FEE', 'INTEREST', 'ADJUSTMENT', 'CAPTURE', 'REFUND', 'CHARGEBACK',
  'REVERSAL', 'ACH_CREDIT', 'ACH_DEBIT', 'ACH_RETURN', 'WIRE_OUT', 'WIRE_RETURN', 'LOAN_DISBURSEMENT', 'LOAN_PAYMENT',
  'ESCROW', 'CHARGE_OFF', 'FX_CONVERSION', 'SETTLEMENT',
]

/** The bank's own ledger accounts have no page of their own. */
const isBankAccount = (id: string) =>
  id.startsWith('OP-') || /^CH-COMM-(SEEDBANK|FEEINCOM|INTEREST|EXTERNAL)-/.test(id)

function AccountLink({ id }: { id: string }) {
  if (isBankAccount(id)) return <span className="whitespace-nowrap font-mono text-xs text-slate-500">{id}</span>
  return <Link to={`/accounts/${id}`} className="whitespace-nowrap font-mono text-xs text-purple-700 hover:underline">{id}</Link>
}

export function Transactions() {
  const [search, setSearch] = useState('')
  const [type, setType] = useState('')
  const [from, setFrom] = useState('')
  const [to, setTo] = useState('')
  const [creating, setCreating] = useState(false)
  const { data: summary } = useQuery<Summary>('/operations/summary')
  const { data, loading, error, page, onNext, onPrevious } = usePagedQuery<Page & { transactions: Transaction[] }>(
    '/transactions',
    {
      q: useDebounced(search),
      type,
      from: from && `${from}T00:00:00.000Z`,
      to: to && `${to}T23:59:59.999Z`,
    }
  )
  const transactions = data?.transactions ?? []

  const exportPage = () =>
    downloadCsv(`transactions-page-${page}.csv`, [
      ['ID', 'Date (UTC)', 'Type', 'Status', 'From', 'To', 'Amount', 'Currency', 'Memo'],
      ...transactions.map((t) => [
        t.id, t.created_at, t.type, t.status, t.debit_account, t.credit_account,
        (t.amount.value / 100).toFixed(2), t.amount.currency, t.memo ?? '',
      ]),
    ])

  return (
    <div className="space-y-6 animate-fade-in">
      <PageHeader
        title="Transactions"
        subtitle="Every entry in the ledger, newest first"
        actions={
          <>
            <Button variant="outline" onClick={exportPage} disabled={transactions.length === 0}>
              <Download className="h-4 w-4" />
              Export this page
            </Button>
            <Button onClick={() => setCreating(true)}>
              <Plus className="h-4 w-4" />
              New transaction
            </Button>
          </>
        }
      />

      <div className="grid gap-4 md:grid-cols-3">
        <StatTile label="Transactions today" value={summary?.today.transactions.toLocaleString()} icon={ArrowLeftRight} />
        <StatTile label="Volume today" value={summary ? formatCents(summary.today.volume) : undefined} note="FXUSD entries" icon={TrendingUp} tone="success" />
        <StatTile label="Matching these filters" value={data?.total?.toLocaleString()} icon={ListFilter} />
      </div>

      <Filters>
        <SearchInput value={search} onChange={setSearch} placeholder="Search by ID, memo, reference or account" />
        <Select aria-label="Type" value={type} onChange={(e) => setType(e.target.value)} options={[{ value: '', label: 'All types' }, ...TYPES.map((value) => ({ value, label: humanize(value) }))]} />
        <Input aria-label="From date" type="date" value={from} max={to || undefined} onChange={(e) => setFrom(e.target.value)} />
        <Input aria-label="To date" type="date" value={to} min={from || undefined} onChange={(e) => setTo(e.target.value)} />
      </Filters>

      <Listing
        columns={['Transaction', 'Type', 'From', 'To', 'Amount>', 'Status', 'Date (UTC)']}
        loading={loading}
        error={error}
        count={transactions.length}
        empty={{ title: 'No transactions found', description: 'Post one, or change the filters.' }}
      >
        {transactions.map((transaction) => (
          <TableRow key={transaction.id}>
            <TableCell>
              <p className="font-medium">{transaction.memo || humanize(transaction.type)}</p>
              <p className="font-mono text-xs text-slate-500">{transaction.id}</p>
            </TableCell>
            <TableCell><Badge variant="purple" className="whitespace-nowrap">{humanize(transaction.type)}</Badge></TableCell>
            <TableCell><AccountLink id={transaction.debit_account} /></TableCell>
            <TableCell><AccountLink id={transaction.credit_account} /></TableCell>
            <TableCell className="text-right font-medium tabular-nums">{formatAmount(transaction.amount)}</TableCell>
            <TableCell><StatusBadge status={transaction.status} /></TableCell>
            <TableCell className="whitespace-nowrap text-slate-500">{formatDateTime(transaction.created_at)}</TableCell>
          </TableRow>
        ))}
      </Listing>
      <Pager page={page} shown={transactions.length} total={data?.total} noun="transactions" onNext={onNext} onPrevious={onPrevious} />

      {creating && (
        <FormModal
          title="New transaction"
          description="Money moves from the debit account to the credit account"
          submitLabel="Post transaction"
          onClose={() => setCreating(false)}
          onSubmit={(value) =>
            api.post('/transactions', {
              type: value('type'),
              debit_account: value('debit'),
              credit_account: value('credit'),
              amount: { value: toCents(value('amount') ?? ''), currency: value('currency') },
              memo: value('memo'),
              reference: value('reference'),
            })
          }
        >
          <Select label="Type" name="type" options={['TRANSFER', 'PAYMENT', 'FEE', 'ADJUSTMENT'].map((value) => ({ value, label: humanize(value) }))} />
          <Input label="Debit account" name="debit" placeholder="CH-RETL-XXXXXXXX-XX" className="font-mono" required />
          <Input label="Credit account" name="credit" placeholder="SV-RETL-XXXXXXXX-XX" className="font-mono" required />
          <div className="grid grid-cols-2 gap-4">
            <Input label="Amount" name="amount" type="number" min="0.01" step="0.01" required />
            <Select label="Currency" name="currency" options={CURRENCY_OPTIONS} />
          </div>
          <Input label="Memo" name="memo" maxLength={255} />
          <Input label="Reference" name="reference" />
        </FormModal>
      )}
    </div>
  )
}
