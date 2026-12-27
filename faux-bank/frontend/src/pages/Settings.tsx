import { useState } from 'react'
import { LogOut } from 'lucide-react'
import { api, signOut } from '@/api/client'
import { PageHeader } from '@/components/layout/Header'
import {
  Button, Card, CardContent, Facts, FormModal, Input, Listing, PageLoader, TableCell, TableRow, Tabs, TabsContent,
  TabsList, TabsTrigger,
} from '@/components/ui'
import { useQuery } from '@/hooks/useQuery'
import { AGENT_TYPES } from '@/lib/capabilities'
import { formatCents, formatDate, humanize } from '@/lib/utils'
import type { Agent, ExchangeRate, Fee } from '@/types'

const RATE_SCALE = 100_000_000
const isRate = (fee: Fee) => fee.key.endsWith('_bps')
const feeName = (fee: Fee) => humanize(fee.key.replace(/_bps$/, ''))
const feeValue = (fee: Fee) => (isRate(fee) ? `${(fee.value / 100).toFixed(2)}%` : formatCents(fee.value))

export function Settings() {
  return (
    <div className="space-y-6 animate-fade-in">
      <PageHeader title="Settings" subtitle="Fees, exchange rates and this connection" />
      <Tabs defaultValue="fees">
        <TabsList>
          <TabsTrigger value="fees">Fees</TabsTrigger>
          <TabsTrigger value="rates">Exchange rates</TabsTrigger>
          <TabsTrigger value="connection">Connection</TabsTrigger>
        </TabsList>
        <TabsContent value="fees"><Fees /></TabsContent>
        <TabsContent value="rates"><Rates /></TabsContent>
        <TabsContent value="connection"><Connection /></TabsContent>
      </Tabs>
    </div>
  )
}

function Fees() {
  const [editing, setEditing] = useState<Fee | null>(null)
  const { data, loading, error } = useQuery<{ config: Fee[] }>('/operations/config')
  const fees = data?.config ?? []
  return (
    <>
      <Listing columns={['Fee', 'Amount>', 'Changed by', '']} loading={loading} error={error} count={fees.length} empty={{ title: 'No fees set' }}>
        {fees.map((fee) => (
          <TableRow key={fee.key}>
            <TableCell className="font-medium">{feeName(fee)}</TableCell>
            <TableCell className="text-right tabular-nums">{feeValue(fee)}</TableCell>
            <TableCell className="text-slate-500">{fee.updated_by ?? 'Original value'}</TableCell>
            <TableCell className="text-right"><Button variant="ghost" size="sm" aria-label={`Change ${feeName(fee)}`} onClick={() => setEditing(fee)}>Change</Button></TableCell>
          </TableRow>
        ))}
      </Listing>
      {editing && (
        <FormModal
          title={feeName(editing)}
          description="Applies from the next charge"
          submitLabel="Save"
          onClose={() => setEditing(null)}
          onSubmit={(value) => api.patch('/operations/config', { [editing.key]: Math.round(Number(value('value')) * 100) })}
        >
          <Input label={isRate(editing) ? 'Rate (%)' : 'Amount (F$)'} name="value" type="number" min="0" step="0.01" defaultValue={(editing.value / 100).toFixed(2)} required />
        </FormModal>
      )}
    </>
  )
}

function Rates() {
  const [editing, setEditing] = useState<ExchangeRate | null>(null)
  const { data, loading, error } = useQuery<{ rates: ExchangeRate[] }>('/fx/rates')
  const rates = data?.rates ?? []
  return (
    <>
      <Listing columns={['Pair', 'Mid rate>', 'Spread>', 'Set', '']} loading={loading} error={error} count={rates.length} empty={{ title: 'No rates set' }}>
        {rates.map((rate) => (
          <TableRow key={`${rate.base_currency}${rate.quote_currency}`}>
            <TableCell className="font-medium">{rate.base_currency} to {rate.quote_currency}</TableCell>
            <TableCell className="text-right tabular-nums">{(rate.mid_rate / RATE_SCALE).toFixed(6)}</TableCell>
            <TableCell className="text-right tabular-nums">{(rate.spread_bps / 100).toFixed(2)}%</TableCell>
            <TableCell className="text-slate-500">{rate.source === 'MANUAL' ? `By hand, ${formatDate(rate.as_of)}` : 'Simulated'}</TableCell>
            <TableCell className="text-right"><Button variant="ghost" size="sm" onClick={() => setEditing(rate)}>Change</Button></TableCell>
          </TableRow>
        ))}
      </Listing>
      {editing && (
        <FormModal
          title={`${editing.base_currency} to ${editing.quote_currency}`}
          description="The opposite direction is updated to match"
          submitLabel="Save"
          onClose={() => setEditing(null)}
          onSubmit={(value) =>
            api.put('/fx/rates', {
              base_currency: editing.base_currency,
              quote_currency: editing.quote_currency,
              mid_rate: Number(value('mid')),
              spread_bps: Math.round(Number(value('spread')) * 100),
            })
          }
        >
          <Input label="Mid rate" name="mid" type="number" min="0.000001" step="0.000001" defaultValue={(editing.mid_rate / RATE_SCALE).toFixed(6)} required />
          <Input label="Spread (%)" name="spread" type="number" min="0" max="10" step="0.01" defaultValue={(editing.spread_bps / 100).toFixed(2)} required />
        </FormModal>
      )}
    </>
  )
}

function Connection() {
  const { data: agent, loading } = useQuery<Agent>('/agents/me')
  if (loading || !agent) return <PageLoader />
  return (
    <Card className="max-w-xl">
      <CardContent className="space-y-6 p-6">
        <Facts
          items={[
            ['Agent', <span className="font-mono">{agent.id}</span>],
            ['Type', AGENT_TYPES[agent.type]],
            ['Capabilities', String(agent.capabilities.length)],
            ['Request limit', `${agent.requests_per_minute.toLocaleString()} a minute`],
            ['Token expires', agent.expires_at ? formatDate(agent.expires_at) : 'Never'],
          ]}
        />
        <p className="text-sm text-slate-500">The token is kept in this browser until you disconnect.</p>
        <Button variant="outline" onClick={() => signOut()}><LogOut className="h-4 w-4" />Disconnect</Button>
      </CardContent>
    </Card>
  )
}
