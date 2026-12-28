import { useState } from 'react'
import { Link, useParams } from 'react-router-dom'
import { ArrowLeft, Banknote, Calendar, CircleAlert, Home, Percent, Wallet } from 'lucide-react'
import { api } from '@/api/client'
import { PageHeader } from '@/components/layout/Header'
import { AccountPicker } from '@/components/Pickers'
import {
  Alert, Button, Card, CardContent, Facts, FormModal, Input, Listing, PageLoader, Select, StatTile, StatusBadge,
  TableCell, TableRow, Tabs, TabsContent, TabsList, TabsTrigger,
} from '@/components/ui'
import { useQuery } from '@/hooks/useQuery'
import { formatAmount, formatCents, formatDate, humanize, toCents } from '@/lib/utils'
import type { Amount, Customer, Loan, LoanInstallment, PayoffQuote } from '@/types'

const MICROS_PER_CENT = 10_000

export function LoanDetail() {
  const { loanId = '' } = useParams()
  const [dialog, setDialog] = useState<'pay' | 'payoff' | 'bill' | 'escrow' | null>(null)
  const [notice, setNotice] = useState('')
  const [failure, setFailure] = useState('')
  const { data: loan, loading, error } = useQuery<Loan>(`/loans/${loanId}`)
  const { data: customer } = useQuery<Customer>(loan && `/customers/${loan.customer_id}`)
  const close = () => setDialog(null)

  const back = (
    <Link to="/loans" className="mb-4 inline-flex items-center gap-1 text-sm text-slate-500 hover:text-purple-600">
      <ArrowLeft className="h-4 w-4" />
      All loans
    </Link>
  )
  if (loading) return <PageLoader />
  if (!loan) return <div>{back}<Alert variant="error" title="Could not load this loan">{error}</Alert></div>

  const open = loan.status !== 'PAID_OFF' && loan.status !== 'CHARGED_OFF'
  const { escrow } = loan
  const analyse = async () => {
    setFailure('')
    try {
      const result = await api.post<{ shortage: Amount; surplus: Amount; refund_due: Amount; new_monthly_amount: Amount }>(`/loans/${loan.id}/escrow/analysis`)
      const finding =
        result.shortage.value > 0 ? `Short by ${formatAmount(result.shortage)}.`
        : result.refund_due.value > 0 ? `Over by ${formatAmount(result.surplus)}, which is due back to the borrower.`
        : 'The balance is where it should be.'
      setNotice(`${finding} The monthly escrow payment is now ${formatAmount(result.new_monthly_amount)}.`)
    } catch (cause) {
      setFailure(cause instanceof Error ? cause.message : 'Something went wrong')
    }
  }

  return (
    <div className="space-y-6 animate-fade-in">
      <div>
        {back}
        <PageHeader
          title={`${loan.product === 'HELOC' ? 'Home equity' : humanize(loan.product)} loan`}
          subtitle={`${loan.id}${customer ? ` · ${customer.name}` : ''}`}
          actions={open && (
            <div className="flex gap-2">
              <Button onClick={() => setDialog('pay')}><Banknote className="h-4 w-4" />Make a payment</Button>
              <Button variant="outline" onClick={() => setDialog('payoff')}>Pay off</Button>
            </div>
          )}
        />
      </div>

      {loan.days_past_due > 0 && open && (
        <Alert variant="warning" title={`${loan.days_past_due} days late`}>
          The payment due {loan.next_due_date && formatDate(loan.next_due_date)} has not arrived. The loan is written off at 180 days.
        </Alert>
      )}
      {failure && <Alert variant="error" onClose={() => setFailure('')}>{failure}</Alert>}
      {notice && <Alert variant="success" onClose={() => setNotice('')}>{notice}</Alert>}

      <div className="grid gap-4 md:grid-cols-2 lg:grid-cols-4">
        <StatTile label="Principal owed" value={formatCents(loan.current_principal)} note={`of ${formatCents(loan.original_principal)}`} icon={Wallet} />
        <StatTile label="Interest accrued" value={formatCents(Math.round(loan.accrued_interest_micros / MICROS_PER_CENT))} note={`${(loan.interest_rate_bps / 100).toFixed(2)}% a year`} icon={Percent} />
        <StatTile label="Next payment" value={open ? formatCents(loan.payment_amount + escrow.monthly_amount) : 'None'} note={loan.next_due_date && `Due ${formatDate(loan.next_due_date)}`} icon={Calendar} />
        <StatTile label="Late fees owed" value={formatCents(loan.fees_due)} icon={CircleAlert} tone={loan.fees_due > 0 ? 'warning' : 'purple'} />
      </div>

      <Tabs defaultValue="schedule">
        <TabsList>
          <TabsTrigger value="schedule">Schedule</TabsTrigger>
          <TabsTrigger value="escrow">Escrow</TabsTrigger>
          <TabsTrigger value="details">Details</TabsTrigger>
        </TabsList>
        <TabsContent value="schedule"><Schedule loanId={loan.id} /></TabsContent>
        <TabsContent value="escrow">
          <Card className="max-w-xl">
            <CardContent className="space-y-6 p-6">
              {escrow.enabled ? (
                <Facts
                  items={[
                    ['Balance', formatCents(escrow.balance)],
                    ['Collected each month', formatCents(escrow.monthly_amount)],
                    ['Property tax a year', formatCents(escrow.annual_tax)],
                    ['Insurance a year', formatCents(escrow.annual_insurance)],
                  ]}
                />
              ) : (
                <p className="text-sm text-slate-600">This loan does not collect for tax or insurance.</p>
              )}
              {open && (
                <div className="flex flex-wrap gap-2">
                  <Button variant="outline" onClick={() => setDialog('escrow')}><Home className="h-4 w-4" />Change yearly bills</Button>
                  {escrow.enabled && <Button variant="outline" onClick={() => setDialog('bill')}>Pay a bill</Button>}
                  {escrow.enabled && <Button variant="outline" onClick={analyse}>Run yearly analysis</Button>}
                </div>
              )}
            </CardContent>
          </Card>
        </TabsContent>
        <TabsContent value="details">
          <Card className="max-w-xl">
            <CardContent className="p-6">
              <Facts
                items={[
                  ['Status', <StatusBadge status={loan.status} />],
                  ['Borrower', customer?.name ?? loan.customer_id],
                  ['Ledger account', <Link to={`/accounts/${loan.account_id}`} className="font-mono text-purple-700 hover:underline">{loan.account_id}</Link>],
                  ['Term', `${loan.term_months} months`],
                  ['Started', formatDate(loan.origination_date)],
                  ['Final payment', formatDate(loan.maturity_date)],
                ]}
              />
            </CardContent>
          </Card>
        </TabsContent>
      </Tabs>

      {dialog === 'pay' && (
        <FormModal
          title="Make a payment"
          description="Covers interest, then principal, escrow and fees, in that order"
          submitLabel="Pay"
          size="xl"
          onClose={close}
          onSubmit={(value) =>
            api.post(`/loans/${loan.id}/payments`, {
              amount: { value: toCents(value('amount') ?? ''), currency: 'FXUSD' },
              from_account_id: value('account'),
              principal_only: value('extra') === 'on',
            })
          }
        >
          <AccountPicker label="From account" name="account" types={['CH', 'SV', 'MM']} currency="FXUSD" />
          <Input label="Amount (F$)" name="amount" type="number" min="0.01" step="0.01" defaultValue={((loan.payment_amount + escrow.monthly_amount) / 100).toFixed(2)} required />
          <label className="flex items-center gap-2 text-sm">
            <input type="checkbox" name="extra" className="rounded border-slate-300 text-purple-600 focus:ring-purple-500" />
            Extra payment: put all of it toward principal
          </label>
        </FormModal>
      )}
      {dialog === 'payoff' && <Payoff loan={loan} onClose={close} />}
      {dialog === 'escrow' && (
        <FormModal
          title="Yearly bills"
          description="Changes every payment still to come"
          submitLabel="Save"
          onClose={close}
          onSubmit={(value) =>
            api.patch(`/loans/${loan.id}/escrow`, {
              annual_tax: Math.round(Number(value('tax')) * 100),
              annual_insurance: Math.round(Number(value('insurance')) * 100),
            })
          }
        >
          <Input label="Property tax (F$)" name="tax" type="number" min="0" step="0.01" defaultValue={escrow.annual_tax / 100} required />
          <Input label="Insurance (F$)" name="insurance" type="number" min="0" step="0.01" defaultValue={escrow.annual_insurance / 100} required />
        </FormModal>
      )}
      {dialog === 'bill' && (
        <FormModal
          title="Pay a bill"
          description={`Escrow holds ${formatCents(escrow.balance)}`}
          submitLabel="Pay bill"
          onClose={close}
          onSubmit={(value) =>
            api.post(`/loans/${loan.id}/escrow/disburse`, { purpose: value('purpose'), amount: toCents(value('amount') ?? ''), payee: value('payee') })
          }
        >
          <Select label="Bill" name="purpose" options={[{ value: 'PROPERTY_TAX', label: 'Property tax' }, { value: 'INSURANCE', label: 'Insurance' }]} />
          <Input label="Amount (F$)" name="amount" type="number" min="0.01" step="0.01" required />
          <Input label="Paid to" name="payee" maxLength={128} required />
        </FormModal>
      )}
    </div>
  )
}

function Payoff({ loan, onClose }: { loan: Loan; onClose: () => void }) {
  const { data: quote, error } = useQuery<PayoffQuote>(`/loans/${loan.id}/payoff`)
  return (
    <FormModal
      title="Pay off the loan"
      submitLabel="Pay off"
      size="xl"
      onClose={onClose}
      onSubmit={async (value) => {
        if (!quote) throw new Error(error ?? 'The payoff amount is still loading')
        await api.post(`/loans/${loan.id}/payments`, { amount: quote.total_payoff, from_account_id: value('account') })
      }}
    >
      {error && <Alert variant="error">{error}</Alert>}
      {quote && (
        <>
          <Facts
            items={[
              ['Principal', formatAmount(quote.principal)],
              [`Interest to ${formatDate(quote.good_through_date)}`, formatAmount(quote.accrued_interest)],
              ['Late fees', formatAmount(quote.fees)],
              ['Most it will cost', <strong>{formatAmount(quote.total_payoff)}</strong>],
            ]}
          />
          <p className="text-sm text-slate-600">
            Paying today collects only the interest owed so far.
            {quote.escrow_balance.value > 0 && ` The escrow balance of ${formatAmount(quote.escrow_balance)} is refunded.`}
          </p>
        </>
      )}
      <AccountPicker label="From account" name="account" types={['CH', 'SV', 'MM']} currency="FXUSD" />
    </FormModal>
  )
}

function Schedule({ loanId }: { loanId: string }) {
  const [all, setAll] = useState(false)
  const { data, loading, error } = useQuery<{ schedule: LoanInstallment[] }>(`/loans/${loanId}/schedule`)
  const schedule = data?.schedule ?? []
  const shown = all ? schedule : schedule.slice(0, 24)
  return (
    <div className="space-y-4">
      <Listing columns={['Payment', 'Due', 'Total>', 'Principal>', 'Interest>', 'Escrow>', 'Left after>', '']} loading={loading} error={error} count={schedule.length} empty={{ title: 'No schedule' }}>
        {shown.map((row) => (
          <TableRow key={row.period}>
            <TableCell>{row.period} of {schedule.length}</TableCell>
            <TableCell className="whitespace-nowrap">{formatDate(row.due_date)}</TableCell>
            {[row.payment, row.principal, row.interest, row.escrow, row.balance_after].map((cents, index) => (
              <TableCell key={index} className="text-right tabular-nums">{formatCents(cents)}</TableCell>
            ))}
            <TableCell>{row.paid && <StatusBadge status="PAID" />}</TableCell>
          </TableRow>
        ))}
      </Listing>
      {schedule.length > shown.length && (
        <Button variant="outline" onClick={() => setAll(true)}>Show all {schedule.length} payments</Button>
      )}
    </div>
  )
}
