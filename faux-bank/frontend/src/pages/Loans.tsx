import { useState } from 'react'
import { useNavigate } from 'react-router-dom'
import { Plus } from 'lucide-react'
import { api, withParams } from '@/api/client'
import { PageHeader } from '@/components/layout/Header'
import { CustomerPicker } from '@/components/Pickers'
import { Button, Filters, FormModal, Input, Listing, Select, StatusBadge, TableCell, TableRow } from '@/components/ui'
import { useDebounced, useQuery } from '@/hooks/useQuery'
import { ACCOUNT_TYPES } from '@/lib/accounts'
import { formatCents, formatDate, humanize, toCents } from '@/lib/utils'
import type { Account, Loan } from '@/types'

const options = (values: string[]) => values.map((value) => ({ value, label: value === 'HELOC' ? 'Home equity line' : humanize(value) }))
const PRODUCTS = ['PERSONAL', 'AUTO', 'MORTGAGE', 'HELOC', 'STUDENT', 'BUSINESS']

export function Loans() {
  const navigate = useNavigate()
  const [status, setStatus] = useState('')
  const [creating, setCreating] = useState(false)
  const { data, loading, error } = useQuery<{ loans: Loan[] }>(withParams('/loans', { status, limit: 200 }))
  const loans = data?.loans ?? []

  return (
    <div className="space-y-6 animate-fade-in">
      <PageHeader
        title="Loans"
        subtitle="Interest accrues and late payments age when the end-of-day jobs run"
        actions={<Button onClick={() => setCreating(true)}><Plus className="h-4 w-4" />New loan</Button>}
      />
      <Filters>
        <Select aria-label="Status" value={status} onChange={(e) => setStatus(e.target.value)} options={[{ value: '', label: 'All statuses' }, ...options(['ACTIVE', 'DELINQUENT', 'DEFAULT', 'PAID_OFF', 'CHARGED_OFF'])]} />
      </Filters>
      <Listing
        columns={['Loan', 'Rate>', 'Owed>', 'Monthly>', 'Next due', 'Status']}
        loading={loading}
        error={error}
        count={loans.length}
        empty={{ title: 'No loans', description: 'Lend to a verified customer to start one.' }}
      >
        {loans.map((loan) => (
          <TableRow key={loan.id} className="cursor-pointer" onClick={() => navigate(`/loans/${loan.id}`)}>
            <TableCell>
              <p className="font-medium">{options([loan.product])[0].label}</p>
              <p className="whitespace-nowrap font-mono text-xs text-slate-500">{loan.id}</p>
            </TableCell>
            <TableCell className="text-right tabular-nums">{(loan.interest_rate_bps / 100).toFixed(2)}%</TableCell>
            <TableCell className="text-right">
              <p className="font-medium tabular-nums">{formatCents(loan.current_principal)}</p>
              <p className="text-xs tabular-nums text-slate-500">of {formatCents(loan.original_principal)}</p>
            </TableCell>
            <TableCell className="text-right tabular-nums">{formatCents(loan.payment_amount + loan.escrow.monthly_amount)}</TableCell>
            <TableCell className="whitespace-nowrap text-slate-500">{loan.next_due_date ? formatDate(loan.next_due_date) : 'None'}</TableCell>
            <TableCell>
              <StatusBadge status={loan.status} />
              {loan.days_past_due > 0 && <p className="mt-1 text-xs text-slate-500">{loan.days_past_due} days late</p>}
            </TableCell>
          </TableRow>
        ))}
      </Listing>
      {creating && <NewLoan onClose={() => setCreating(false)} onCreated={(id) => navigate(`/loans/${id}`)} />}
    </div>
  )
}

function NewLoan({ onClose, onCreated }: { onClose: () => void; onCreated: (id: string) => void }) {
  const [customer, setCustomer] = useState('')
  const [product, setProduct] = useState('PERSONAL')
  const [terms, setTerms] = useState({ amount: '', rate: '', months: '' })
  const { data: accounts } = useQuery<{ accounts: Account[] }>(customer && withParams('/accounts', { owner_id: customer, status: 'ACTIVE', limit: 200 }))
  const payable = accounts?.accounts.filter((account) => account.currency === 'FXUSD' && !['LN', 'MG', 'LC', 'CC'].includes(account.type)) ?? []

  const cents = Math.round(Number(terms.amount) * 100)
  const bps = Math.round(Number(terms.rate) * 100)
  const priced = cents > 0 && terms.rate !== '' && bps >= 0 && Number(terms.months) >= 1
  const preview = useDebounced(priced ? withParams('/loans/preview', { principal: cents, interest_rate_bps: bps, term_months: terms.months }) : '')
  const { data: price } = useQuery<{ monthly_payment: number; total_interest: number }>(priced && preview ? preview : null)
  const term = (key: keyof typeof terms) => ({
    value: terms[key],
    onChange: (event: { target: { value: string } }) => setTerms({ ...terms, [key]: event.target.value }),
  })

  return (
    <FormModal
      title="New loan"
      submitLabel="Create loan"
      size="xl"
      onClose={onClose}
      onSubmit={async (value) => {
        const tax = value('tax')
        const insurance = value('insurance')
        const loan = await api.post<Loan>('/loans', {
          customer_id: value('customer'),
          product,
          principal: { value: toCents(terms.amount), currency: 'FXUSD' },
          interest_rate_bps: bps,
          term_months: Number(terms.months),
          disbursement_account_id: value('account'),
          escrow: tax || insurance
            ? { annual_tax: tax ? toCents(tax) : 0, annual_insurance: insurance ? toCents(insurance) : 0 }
            : undefined,
        })
        onCreated(loan.id)
      }}
    >
      <CustomerPicker onPick={setCustomer} />
      <div className="grid grid-cols-2 gap-4">
        <Select label="Product" value={product} onChange={(e) => setProduct(e.target.value)} options={options(PRODUCTS)} />
        <Input label="Amount (F$)" type="number" min="0.01" step="0.01" required {...term('amount')} />
        <Input label="Yearly rate (%)" type="number" min="0" max="500" step="0.01" required {...term('rate')} />
        <Input label="Months" type="number" min="1" max="480" step="1" required {...term('months')} />
      </div>
      <Select
        label="Pay the money into"
        name="account"
        options={[{ value: '', label: "Outside the bank, on the borrower's behalf" }, ...payable.map((account) => ({ value: account.id, label: `${account.name || ACCOUNT_TYPES[account.type]} (${account.id})` }))]}
      />
      {product === 'MORTGAGE' && (
        <div className="grid grid-cols-2 gap-4">
          <Input label="Property tax a year (F$)" name="tax" type="number" min="0.01" step="0.01" hint="Collected monthly into escrow" />
          <Input label="Insurance a year (F$)" name="insurance" type="number" min="0.01" step="0.01" />
        </div>
      )}
      <p className="rounded-lg bg-purple-50 p-3 text-sm text-purple-900" aria-live="polite">
        {price
          ? `${formatCents(price.monthly_payment)} a month before escrow, ${formatCents(price.total_interest)} interest in all`
          : 'Enter the amount, rate and months to see the payment.'}
      </p>
    </FormModal>
  )
}
