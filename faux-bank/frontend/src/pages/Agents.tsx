import { useState } from 'react'
import { Activity, Bot, Copy, Pause, Play, Plus, SlidersHorizontal, Trash2 } from 'lucide-react'
import { api } from '@/api/client'
import { PageHeader } from '@/components/layout/Header'
import {
  Alert, Badge, Button, FormModal, Input, Listing, Modal, SearchInput, Select, StatTile, StatusBadge, TableCell, TableRow,
} from '@/components/ui'
import { useQuery } from '@/hooks/useQuery'
import { AGENT_TYPES, ALL_CAPABILITIES } from '@/lib/capabilities'
import { formatCents, formatDateTime, humanize, toCents } from '@/lib/utils'
import type { Agent, AgentCredentials } from '@/types'

export function Agents() {
  const [search, setSearch] = useState('')
  const [registering, setRegistering] = useState(false)
  const [credentials, setCredentials] = useState<AgentCredentials | null>(null)
  const [action, setAction] = useState<{ kind: 'suspend' | 'revoke' | 'limits'; agent: Agent } | null>(null)
  const [failure, setFailure] = useState('')
  const { data, loading, error } = useQuery<{ agents: Agent[] }>('/agents')
  const { data: me } = useQuery<Agent>('/agents/me')
  const agents = data?.agents ?? []
  const shown = agents.filter((agent) => `${agent.id} ${AGENT_TYPES[agent.type]}`.toLowerCase().includes(search.toLowerCase()))
  const count = (status: string) => data && agents.filter((agent) => agent.status === status).length

  const reactivate = (agent: Agent) => {
    setFailure('')
    api.post(`/agents/${agent.id}/reactivate`).catch((cause: Error) => setFailure(cause.message))
  }

  return (
    <div className="space-y-6 animate-fade-in">
      <PageHeader
        title="Agents"
        subtitle="Who can call the bank, and what each may do"
        actions={
          <Button onClick={() => setRegistering(true)}>
            <Plus className="h-4 w-4" />
            Register agent
          </Button>
        }
      />
      {failure && <Alert variant="error" onClose={() => setFailure('')}>{failure}</Alert>}

      <div className="grid gap-4 md:grid-cols-3">
        <StatTile label="Agents" value={data?.agents.length} icon={Bot} />
        <StatTile label="Active" value={count('ACTIVE') ?? undefined} icon={Activity} tone="success" />
        <StatTile label="Suspended" value={count('SUSPENDED') ?? undefined} icon={Pause} tone="warning" />
      </div>

      <SearchInput value={search} onChange={setSearch} placeholder="Search by agent ID or type" />

      <Listing
        columns={['Agent', 'Capabilities', 'Limits', 'Accounts', 'Status', 'Last active', '']}
        loading={loading}
        error={error}
        count={shown.length}
        empty={{ title: 'No agents found' }}
      >
        {shown.map((agent) => (
          <TableRow key={agent.id}>
            <TableCell>
              <p className="font-mono text-sm font-medium">{agent.id}</p>
              <p className="text-xs text-slate-500">{AGENT_TYPES[agent.type]}{agent.id === me?.id && ' (you)'}</p>
            </TableCell>
            <TableCell>
              <div className="flex max-w-xs flex-wrap gap-1" title={agent.capabilities.map(humanize).join(', ')}>
                {agent.capabilities.slice(0, 3).map((capability) => (
                  <Badge key={capability} variant="outline" size="sm">{humanize(capability)}</Badge>
                ))}
                {agent.capabilities.length > 3 && <Badge variant="outline" size="sm">+{agent.capabilities.length - 3}</Badge>}
              </div>
            </TableCell>
            <TableCell className="whitespace-nowrap text-xs text-slate-600">
              <p>{agent.requests_per_minute.toLocaleString()} requests/min</p>
              <p>{formatCents(agent.single_transaction_limit)} each, {formatCents(agent.daily_amount_limit)} a day</p>
            </TableCell>
            <TableCell className="font-mono text-xs">{agent.account_patterns?.join(', ') || 'All'}</TableCell>
            <TableCell><StatusBadge status={agent.status} /></TableCell>
            <TableCell className="whitespace-nowrap text-xs text-slate-500">
              {agent.last_active_at ? `${formatDateTime(agent.last_active_at)} UTC` : 'Never'}
            </TableCell>
            <TableCell>
              {agent.status !== 'REVOKED' && (
                <div className="flex justify-end">
                  <Button variant="ghost" size="sm" title="Limits" aria-label={`Limits for ${agent.id}`} onClick={() => setAction({ kind: 'limits', agent })}><SlidersHorizontal className="h-4 w-4" /></Button>
                  {agent.id !== me?.id && (
                    <>
                      {agent.status === 'ACTIVE' ? (
                        <Button variant="ghost" size="sm" title="Suspend" aria-label={`Suspend ${agent.id}`} onClick={() => setAction({ kind: 'suspend', agent })}><Pause className="h-4 w-4" /></Button>
                      ) : (
                        <Button variant="ghost" size="sm" title="Reactivate" aria-label={`Reactivate ${agent.id}`} onClick={() => reactivate(agent)}><Play className="h-4 w-4" /></Button>
                      )}
                      <Button variant="ghost" size="sm" title="Revoke" aria-label={`Revoke ${agent.id}`} onClick={() => setAction({ kind: 'revoke', agent })}><Trash2 className="h-4 w-4 text-error-500" /></Button>
                    </>
                  )}
                </div>
              )}
            </TableCell>
          </TableRow>
        ))}
      </Listing>

      {registering && <RegisterAgent onClose={() => setRegistering(false)} onRegistered={setCredentials} />}
      {credentials && <Credentials credentials={credentials} onClose={() => setCredentials(null)} />}
      {action?.kind === 'limits' && <Limits agent={action.agent} onClose={() => setAction(null)} />}
      {action && action.kind !== 'limits' && (
        <FormModal
          title={`${humanize(action.kind)} ${action.agent.id}?`}
          submitLabel={`${humanize(action.kind)} agent`}
          danger
          onClose={() => setAction(null)}
          onSubmit={() => api.post(`/agents/${action.agent.id}/${action.kind}`)}
        >
          <p className="text-sm text-slate-600">
            {action.kind === 'revoke'
              ? 'Its token stops working for good. This cannot be undone.'
              : 'Its token stops working until you reactivate it.'}
          </p>
        </FormModal>
      )}
    </div>
  )
}

function RegisterAgent({ onClose, onRegistered }: { onClose: () => void; onRegistered: (credentials: AgentCredentials) => void }) {
  return (
    <FormModal
      title="Register agent"
      submitLabel="Register"
      size="lg"
      onClose={onClose}
      onSubmit={async (value, form) => {
        onRegistered(
          await api.post<AgentCredentials>('/agents/register', {
            agent_id: value('id'),
            agent_type: value('type'),
            capabilities_requested: form.getAll('capability'),
            rate_limits: {
              requests_per_minute: Number(value('requests')),
              transactions_per_minute: Number(value('transactions')),
              amount_per_day: toCents(value('daily') ?? ''),
            },
          })
        )
      }}
    >
      <Input label="Agent ID" name="id" pattern="[a-z0-9\-]{3,64}" hint="Lowercase letters, numbers and hyphens" className="font-mono" required />
      <Select label="Type" name="type" options={Object.entries(AGENT_TYPES).map(([value, label]) => ({ value, label }))} />
      <fieldset>
        <legend className="text-sm font-medium text-slate-700">Capabilities</legend>
        <p className="mb-2 text-xs text-slate-500">The bank grants only the ones the type allows.</p>
        <div className="grid max-h-48 grid-cols-2 gap-2 overflow-y-auto rounded-lg border border-slate-200 p-3">
          {ALL_CAPABILITIES.map((capability) => (
            <label key={capability} className="flex items-center gap-2 text-sm">
              <input type="checkbox" name="capability" value={capability} defaultChecked className="rounded border-slate-300 text-purple-600 focus:ring-purple-500" />
              {humanize(capability)}
            </label>
          ))}
        </div>
      </fieldset>
      <div className="grid grid-cols-3 gap-4">
        <Input label="Requests/min" name="requests" type="number" min="1" max="10000" defaultValue="100" required />
        <Input label="Transactions/min" name="transactions" type="number" min="1" max="1000" defaultValue="50" required />
        <Input label="Daily limit (F$)" name="daily" type="number" min="1" defaultValue="1000000" required />
      </div>
    </FormModal>
  )
}

function Credentials({ credentials, onClose }: { credentials: AgentCredentials; onClose: () => void }) {
  const [copied, setCopied] = useState(false)
  const copy = () => navigator.clipboard.writeText(credentials.token).then(() => setCopied(true), () => undefined)
  return (
    <Modal open onClose={onClose} title={`${credentials.agent_id} is registered`}>
      <div className="space-y-4">
        <Alert variant="warning" title="Copy the token now">It is not shown again.</Alert>
        <div className="flex items-end gap-2">
          <div className="flex-1">
            <Input label="Token" value={credentials.token} readOnly className="font-mono" onFocus={(e) => e.target.select()} />
          </div>
          <Button variant="outline" onClick={copy}><Copy className="h-4 w-4" />{copied ? 'Copied' : 'Copy'}</Button>
        </div>
        <p className="text-sm text-slate-600">
          Granted: {credentials.capabilities_granted.map(humanize).join(', ') || 'nothing. None of the capabilities asked for suit this type'}.
        </p>
        <div className="flex justify-end"><Button onClick={onClose}>Done</Button></div>
      </div>
    </Modal>
  )
}

function Limits({ agent, onClose }: { agent: Agent; onClose: () => void }) {
  return (
    <FormModal
      title="Limits"
      description={agent.id}
      submitLabel="Save limits"
      onClose={onClose}
      onSubmit={(value) =>
        api.post(`/agents/${agent.id}/scope`, {
          account_patterns: (value('patterns') ?? '').split(/[\s,]+/).filter(Boolean),
          amount_limits: {
            single_transaction: toCents(value('single') ?? ''),
            daily_aggregate: toCents(value('daily') ?? ''),
          },
        })
      }
    >
      <Input label="Accounts" name="patterns" className="font-mono" defaultValue={agent.account_patterns?.join(', ')} hint="Patterns such as MC-COMM-*, separated by commas. Blank means every account." />
      <div className="grid grid-cols-2 gap-4">
        <Input label="Per transaction (F$)" name="single" type="number" min="0.01" step="0.01" defaultValue={agent.single_transaction_limit / 100} required />
        <Input label="Per day (F$)" name="daily" type="number" min="0.01" step="0.01" defaultValue={agent.daily_amount_limit / 100} required />
      </div>
    </FormModal>
  )
}
