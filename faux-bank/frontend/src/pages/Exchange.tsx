import { useEffect, useState, type FormEvent } from 'react'
import { Link } from 'react-router-dom'
import { ArrowRight } from 'lucide-react'
import { api } from '@/api/client'
import { PageHeader } from '@/components/layout/Header'
import { AccountPicker } from '@/components/Pickers'
import {
  Alert, Button, Card, CardContent, CardHeader, CardTitle, Facts, Input, Listing, Pager, Select, TableCell, TableRow,
} from '@/components/ui'
import { usePagedQuery, useQuery } from '@/hooks/useQuery'
import { CURRENCY_OPTIONS } from '@/lib/accounts'
import { formatAmount, formatCents, formatDateTime, toCents } from '@/lib/utils'
import type { AccountType, Currency, ExchangeRate, FxQuote, Page, SimulatedTime, Transaction } from '@/types'

const RATE_SCALE = 100_000_000
const ACCOUNTS: AccountType[] = ['CH', 'SV', 'MM', 'MC', 'TR']

export function Exchange() {
  const { data: rates } = useQuery<{ rates: ExchangeRate[] }>('/fx/rates')
  const { data, loading, error, page, onNext, onPrevious } = usePagedQuery<Page & { transactions: Transaction[] }>(
    '/transactions',
    { type: 'FX_CONVERSION', limit: '20' }
  )
  const legs = data?.transactions ?? []

  return (
    <div className="space-y-6 animate-fade-in">
      <PageHeader title="Currency exchange" subtitle="Move money between accounts held in different currencies" />
      <div className="grid gap-6 lg:grid-cols-3">
        <Card className="lg:col-span-2">
          <CardHeader><CardTitle>Convert</CardTitle></CardHeader>
          <CardContent><Convert /></CardContent>
        </Card>
        <Card>
          <CardHeader className="flex-row items-center justify-between">
            <CardTitle>Mid rates</CardTitle>
            <Link to="/settings" className="text-sm font-medium text-purple-700 hover:underline">Change</Link>
          </CardHeader>
          <CardContent>
            <Facts
              items={(rates?.rates ?? []).map((rate) => [
                `${rate.base_currency} to ${rate.quote_currency}`,
                <span className="tabular-nums">{(rate.mid_rate / RATE_SCALE).toFixed(6)}</span>,
              ])}
            />
          </CardContent>
        </Card>
      </div>

      <h2 className="text-lg font-semibold">Past conversions</h2>
      <Listing
        columns={['Date (UTC)', 'Rate', 'From', 'To', 'Amount>']}
        loading={loading}
        error={error}
        count={legs.length}
        empty={{ title: 'No conversions yet', description: 'Each one appears as two entries, one per currency.' }}
      >
        {legs.map((leg) => (
          <TableRow key={leg.id}>
            <TableCell className="whitespace-nowrap text-slate-500">{formatDateTime(leg.created_at)}</TableCell>
            <TableCell>{leg.memo}</TableCell>
            <TableCell className="whitespace-nowrap font-mono text-xs">{leg.debit_account}</TableCell>
            <TableCell className="whitespace-nowrap font-mono text-xs">{leg.credit_account}</TableCell>
            <TableCell className="text-right font-medium tabular-nums">{formatAmount(leg.amount)}</TableCell>
          </TableRow>
        ))}
      </Listing>
      <Pager page={page} shown={legs.length} total={data?.total} noun="entries" onNext={onNext} onPrevious={onPrevious} />
    </div>
  )
}

/** Ask for a price, then accept it before it runs out. */
function Convert() {
  const [sell, setSell] = useState<Currency>('FXUSD')
  const [buy, setBuy] = useState<Currency>('FXEUR')
  const [held, setHeld] = useState<{ quote: FxQuote; endsAt: number } | null>(null)
  const [left, setLeft] = useState(0)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const [done, setDone] = useState('')

  useEffect(() => {
    if (!held) return
    const tick = () => setLeft(Math.max(0, Math.ceil((held.endsAt - Date.now()) / 1000)))
    const timer = setInterval(tick, 500)
    return () => clearInterval(timer)
  }, [held])

  const attempt = async (work: () => Promise<void>) => {
    setBusy(true)
    setError('')
    setDone('')
    try {
      await work()
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : 'Something went wrong')
    }
    setBusy(false)
  }

  const getQuote = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault()
    const form = new FormData(event.currentTarget)
    void attempt(async () => {
      const quote = await api.post<FxQuote>('/fx/quotes', {
        sell_currency: sell,
        buy_currency: buy,
        sell_amount: toCents(String(form.get('amount'))),
      })
      // The quote expires by the bank's clock, which may be set ahead of ours.
      const { current_time } = await api.get<SimulatedTime>('/testing/time')
      const seconds = (Date.parse(quote.expires_at) - Date.parse(current_time)) / 1000
      setLeft(Math.ceil(seconds))
      setHeld({ quote, endsAt: Date.now() + seconds * 1000 })
    })
  }

  const accept = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault()
    if (!held) return
    const form = new FormData(event.currentTarget)
    const { quote } = held
    void attempt(async () => {
      await api.post('/fx/conversions', { quote_id: quote.id, from_account_id: form.get('from'), to_account_id: form.get('to') })
      setHeld(null)
      setDone(`Converted ${formatCents(quote.sell_amount, quote.sell_currency)} to ${formatCents(quote.buy_amount, quote.buy_currency)}.`)
    })
  }

  return (
    <div className="space-y-4">
      {done && <Alert variant="success" onClose={() => setDone('')}>{done}</Alert>}
      {!held ? (
        <form onSubmit={getQuote} className="space-y-4">
          <div className="grid gap-4 sm:grid-cols-3">
            <Input label="Amount to sell" name="amount" type="number" min="0.01" step="0.01" required />
            <Select label="Sell" value={sell} onChange={(e) => setSell(e.target.value as Currency)} options={CURRENCY_OPTIONS} />
            <Select label="Buy" value={buy} onChange={(e) => setBuy(e.target.value as Currency)} options={CURRENCY_OPTIONS} error={sell === buy ? 'Choose two currencies' : undefined} />
          </div>
          {error && <Alert variant="error">{error}</Alert>}
          <Button type="submit" loading={busy} disabled={sell === buy}>Get a price</Button>
        </form>
      ) : (
        <form onSubmit={accept} className="space-y-4">
          <div className="rounded-lg bg-purple-50 p-4">
            <p className="flex items-center gap-3 text-xl font-bold text-purple-900">
              {formatCents(held.quote.sell_amount, held.quote.sell_currency)}
              <ArrowRight className="h-5 w-5" aria-label="buys" />
              {formatCents(held.quote.buy_amount, held.quote.buy_currency)}
            </p>
            <p className="mt-1 text-sm text-purple-800">
              At {(held.quote.rate / RATE_SCALE).toFixed(6)}, including {formatCents(held.quote.spread_cost, held.quote.sell_currency)} for the bank.{' '}
              {left > 0 ? `Held for ${left} more seconds.` : 'This price has expired.'}
            </p>
          </div>
          <AccountPicker label={`From (${held.quote.sell_currency})`} name="from" types={ACCOUNTS} currency={held.quote.sell_currency} />
          <AccountPicker label={`To (${held.quote.buy_currency})`} name="to" types={ACCOUNTS} currency={held.quote.buy_currency} />
          {error && <Alert variant="error">{error}</Alert>}
          <div className="flex gap-3">
            <Button type="submit" loading={busy} disabled={left === 0}>Convert</Button>
            <Button variant="outline" onClick={() => { setHeld(null); setError('') }}>{left === 0 ? 'Get a new price' : 'Cancel'}</Button>
          </div>
        </form>
      )}
    </div>
  )
}
