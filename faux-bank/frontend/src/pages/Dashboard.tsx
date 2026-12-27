import { useEffect } from 'react'
import { Link } from 'react-router-dom'
import { Activity, AlertTriangle, Bot, Clock, FileCheck, TrendingUp, Wallet } from 'lucide-react'
import { Bar, BarChart, CartesianGrid, ResponsiveContainer, Tooltip, XAxis, YAxis } from 'recharts'
import { refresh } from '@/api/client'
import { PageHeader } from '@/components/layout/Header'
import {
  Alert, Badge, Card, CardContent, CardHeader, CardTitle, PageLoader, StatTile,
} from '@/components/ui'
import { useQuery } from '@/hooks/useQuery'
import { ACCOUNT_TYPES } from '@/lib/accounts'
import { formatAmount, formatCents, formatDateTime, humanize } from '@/lib/utils'
import type { Summary, Transaction } from '@/types'

const REFRESH_MS = 30_000

/** Short axis labels: F$1.5M, F$20K. */
const compact = (cents: number) =>
  `F$${new Intl.NumberFormat('en-US', { notation: 'compact', maximumFractionDigits: 1 }).format(cents / 100)}`

function against(today: number, yesterday: number): string {
  if (yesterday === 0) return 'None yesterday'
  const change = Math.round(((today - yesterday) / yesterday) * 100)
  return `${change > 0 ? '+' : ''}${change}% on all of yesterday`
}

export function Dashboard() {
  const { data: summary, loading, error } = useQuery<Summary>('/operations/summary')
  const { data: recent } = useQuery<{ transactions: Transaction[] }>('/transactions?limit=6')

  useEffect(() => {
    const timer = setInterval(() => document.visibilityState === 'visible' && refresh(), REFRESH_MS)
    return () => clearInterval(timer)
  }, [])

  if (error) return <Alert variant="error" title="Could not load the dashboard">{error}</Alert>
  if (loading || !summary) return <PageLoader />

  const { accounts, today, yesterday } = summary
  const mostAccounts = Math.max(...accounts.by_type.map((row) => row.count), 1)
  const queues = [
    { label: 'KYC reviews waiting', count: summary.pending_kyc, href: '/compliance', icon: FileCheck },
    { label: 'Disputes to decide', count: summary.open_disputes, href: '/compliance', icon: AlertTriangle },
    { label: 'Card holds to capture', count: summary.pending_authorizations, href: '/merchant', icon: Clock },
  ]

  return (
    <div className="space-y-6 animate-fade-in">
      <PageHeader title="Dashboard" subtitle={`As of ${formatDateTime(summary.as_of)} UTC, bank time`} />

      <div className="grid gap-4 md:grid-cols-2 lg:grid-cols-4">
        <StatTile label="Customer accounts" value={accounts.total.toLocaleString()} note={`${accounts.active.toLocaleString()} active`} icon={Wallet} href="/accounts" />
        <StatTile label="Transactions today" value={today.transactions.toLocaleString()} note={against(today.transactions, yesterday.transactions)} icon={Activity} href="/transactions" />
        <StatTile label="Volume today" value={formatCents(today.volume)} note={against(today.volume, yesterday.volume)} icon={TrendingUp} href="/transactions" />
        <StatTile label="Active agents" value={summary.active_agents} icon={Bot} href="/agents" />
      </div>

      <div className="grid gap-6 lg:grid-cols-3">
        <Card className="lg:col-span-2">
          <CardHeader>
            <CardTitle>Volume by hour today</CardTitle>
            <p className="text-sm text-slate-500">FXUSD ledger entries, UTC</p>
          </CardHeader>
          <CardContent>
            {today.transactions === 0 ? (
              <p className="py-20 text-center text-sm text-slate-500">Nothing has been posted today.</p>
            ) : (
              <>
                <div className="h-64" role="img" aria-label="Bar chart of transaction volume for each hour today">
                  <ResponsiveContainer width="100%" height="100%" initialDimension={{ width: 600, height: 256 }}>
                    <BarChart data={summary.hourly} margin={{ left: 8 }}>
                      <CartesianGrid vertical={false} stroke="#e8eaed" />
                      <XAxis dataKey="hour" tickFormatter={(hour: number) => `${String(hour).padStart(2, '0')}:00`} stroke="#6b7280" fontSize={12} tickLine={false} />
                      <YAxis tickFormatter={compact} stroke="#6b7280" fontSize={12} tickLine={false} axisLine={false} width={64} />
                      <Tooltip
                        cursor={{ fill: '#f4f0f9' }}
                        contentStyle={{ border: '1px solid #e8eaed', borderRadius: 8 }}
                        labelFormatter={(hour) => `${String(hour).padStart(2, '0')}:00 to ${String(hour).padStart(2, '0')}:59`}
                        formatter={(value) => [formatCents(Number(value)), 'Volume']}
                        itemStyle={{ color: '#111827' }}
                      />
                      <Bar dataKey="volume" fill="#8b5cb0" radius={[4, 4, 0, 0]} maxBarSize={24} isAnimationActive={false} />
                    </BarChart>
                  </ResponsiveContainer>
                </div>
                <details className="mt-4 text-sm">
                  <summary className="cursor-pointer text-purple-700">Show as a table</summary>
                  <table className="mt-2 w-full max-w-sm">
                    <thead>
                      <tr className="text-left text-slate-500">
                        <th className="font-medium">Hour</th>
                        <th className="text-right font-medium">Entries</th>
                        <th className="text-right font-medium">Volume</th>
                      </tr>
                    </thead>
                    <tbody>
                      {summary.hourly.filter((row) => row.transactions > 0).map((row) => (
                        <tr key={row.hour} className="tabular-nums">
                          <td>{String(row.hour).padStart(2, '0')}:00</td>
                          <td className="text-right">{row.transactions}</td>
                          <td className="text-right">{formatCents(row.volume)}</td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </details>
              </>
            )}
          </CardContent>
        </Card>

        <Card>
          <CardHeader><CardTitle>Accounts by type</CardTitle></CardHeader>
          <CardContent className="space-y-3">
            {accounts.by_type.length === 0 && <p className="text-sm text-slate-500">No accounts yet.</p>}
            {accounts.by_type.map((row) => (
              <div key={row.type}>
                <div className="flex justify-between text-sm">
                  <span className="text-slate-600">{ACCOUNT_TYPES[row.type]}</span>
                  <span className="font-medium tabular-nums">{row.count.toLocaleString()}</span>
                </div>
                <div className="mt-1 h-2 rounded bg-slate-100">
                  <div className="h-2 rounded bg-purple-600" style={{ width: `${(row.count / mostAccounts) * 100}%` }} />
                </div>
              </div>
            ))}
          </CardContent>
        </Card>
      </div>

      <div className="grid gap-6 lg:grid-cols-3">
        <Card className="lg:col-span-2">
          <CardHeader className="flex-row items-center justify-between">
            <CardTitle>Latest transactions</CardTitle>
            <Link to="/transactions" className="text-sm font-medium text-purple-700 hover:underline">View all</Link>
          </CardHeader>
          <CardContent>
            {recent?.transactions.length === 0 && <p className="text-sm text-slate-500">No transactions yet.</p>}
            {recent?.transactions.map((transaction) => (
              <div key={transaction.id} className="flex items-center justify-between gap-4 border-b border-slate-100 py-3 last:border-0">
                <div>
                  <p className="font-medium text-slate-900">{transaction.memo || humanize(transaction.type)}</p>
                  <p className="text-xs text-slate-500">{formatDateTime(transaction.created_at)}</p>
                </div>
                <div className="text-right">
                  <p className="font-medium tabular-nums">{formatAmount(transaction.amount)}</p>
                  <Badge size="sm" variant="outline">{humanize(transaction.type)}</Badge>
                </div>
              </div>
            ))}
          </CardContent>
        </Card>

        <Card>
          <CardHeader><CardTitle>Needs attention</CardTitle></CardHeader>
          <CardContent className="space-y-3">
            {queues.map(({ label, count, href, icon: Icon }) => (
              <Link
                key={label}
                to={href}
                className={`flex items-center gap-3 rounded-lg p-3 text-sm ${count > 0 ? 'bg-warning-50' : 'bg-slate-50 text-slate-500'}`}
              >
                <Icon className={`h-5 w-5 ${count > 0 ? 'text-warning-600' : 'text-slate-400'}`} />
                <span className="flex-1">{label}</span>
                <span className="font-semibold tabular-nums">{count}</span>
              </Link>
            ))}
          </CardContent>
        </Card>
      </div>
    </div>
  )
}
