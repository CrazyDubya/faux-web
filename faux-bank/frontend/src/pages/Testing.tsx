import { useState } from 'react'
import { AlertTriangle, Clock, FastForward, Play, RotateCcw, Trash2, Zap } from 'lucide-react'
import { api } from '@/api/client'
import { PageHeader } from '@/components/layout/Header'
import {
  Alert, Button, Card, CardContent, FormModal, Input, Listing, Select, StatusBadge, TableCell, TableRow, Tabs,
  TabsContent, TabsList, TabsTrigger,
} from '@/components/ui'
import { useQuery } from '@/hooks/useQuery'
import { formatDate, formatDateTime, humanize } from '@/lib/utils'
import type { FailureInjection, JobRun, SimulatedTime } from '@/types'

const NETWORKS = [
  { value: 'FAUXVISA', label: 'Cards' },
  { value: 'FAUXACH', label: 'ACH' },
  { value: 'FAUXWIRE', label: 'Wires' },
]
const FAILURES = ['DECLINED', 'TIMEOUT', 'NETWORK_ERROR', 'DUPLICATE_DETECTED']
const STEPS = [
  { value: 'P1D', label: '1 day' },
  { value: 'P7D', label: '1 week' },
  { value: 'P30D', label: '30 days' },
  { value: 'PT1H', label: '1 hour' },
  { value: 'PT12H', label: '12 hours' },
]
const SCENARIOS = [
  { value: 'MINIMAL', label: 'Empty bank' },
  { value: 'RETAIL_DEMO', label: 'Retail: one customer, checking and savings' },
  { value: 'COMMERCIAL_DEMO', label: 'Commercial: one merchant, two accounts' },
  { value: 'FULL', label: 'Both' },
]

function offsetLabel(seconds: number): string {
  if (seconds === 0) return 'Running in real time'
  const hours = Math.round(Math.abs(seconds) / 3600)
  const amount = hours >= 24 ? `${Math.floor(hours / 24)} days ${hours % 24} hours` : `${hours} hours`
  return `${amount} ${seconds > 0 ? 'ahead of' : 'behind'} real time`
}

export function Testing() {
  const [dialog, setDialog] = useState<'advance' | 'inject' | 'reset' | null>(null)
  const [events, setEvents] = useState<string[] | null>(null)
  const [failure, setFailure] = useState('')
  const { data: time } = useQuery<SimulatedTime>('/testing/time')
  const { data, loading, error } = useQuery<{ failures: FailureInjection[] }>('/testing/network/failures')
  const failures = data?.failures ?? []
  const close = () => setDialog(null)

  return (
    <div className="space-y-6 animate-fade-in">
      <PageHeader
        title="Testing"
        subtitle="Move time, break networks, or start again"
        actions={<Button variant="danger" onClick={() => setDialog('reset')}><RotateCcw className="h-4 w-4" />Reset the bank</Button>}
      />

      <div className="grid gap-4 md:grid-cols-2">
        <Card variant="purple">
          <CardContent className="flex items-center justify-between gap-4 p-6">
            <div>
              <p className="flex items-center gap-2 text-sm text-purple-700"><Clock className="h-4 w-4" />Bank time (UTC)</p>
              <p className="mt-1 text-2xl font-bold text-purple-900">{time ? formatDateTime(time.current_time) : '–'}</p>
              <p className="mt-1 text-sm text-purple-700">{time && offsetLabel(time.time_offset_seconds)}</p>
            </div>
            <Button onClick={() => setDialog('advance')}><FastForward className="h-4 w-4" />Advance</Button>
          </CardContent>
        </Card>
        <Card>
          <CardContent className="flex items-center justify-between gap-4 p-6">
            <div>
              <p className="flex items-center gap-2 text-sm text-slate-500"><Zap className="h-4 w-4" />Failures being injected</p>
              <p className="mt-1 text-2xl font-bold">{failures.length}</p>
              <p className="mt-1 text-sm text-slate-500">{failures.length ? 'Some requests will fail' : 'Every network is healthy'}</p>
            </div>
            <Button variant="outline" onClick={() => setDialog('inject')}><AlertTriangle className="h-4 w-4" />Inject failure</Button>
          </CardContent>
        </Card>
      </div>

      {failure && <Alert variant="error" onClose={() => setFailure('')}>{failure}</Alert>}
      {events && (
        <Alert variant="success" title="Time advanced" onClose={() => setEvents(null)}>
          {events.length === 0 ? 'Nothing was due.' : (
            <ul className="max-h-48 list-disc space-y-1 overflow-y-auto pl-4">
              {events.map((event) => <li key={event}>{event}</li>)}
            </ul>
          )}
        </Alert>
      )}

      <Tabs defaultValue="failures">
        <TabsList>
          <TabsTrigger value="failures">Failures</TabsTrigger>
          <TabsTrigger value="jobs">End-of-day jobs</TabsTrigger>
        </TabsList>
        <TabsContent value="failures">
          <Listing
            columns={['Failure', 'Network', 'Chance>', 'Until', '']}
            loading={loading}
            error={error}
            count={failures.length}
            empty={{ title: 'No failures active', description: 'Inject one to see how your agents cope.' }}
          >
            {failures.map((injected) => (
              <TableRow key={injected.id}>
                <TableCell className="font-medium">{humanize(injected.failure_type)}</TableCell>
                <TableCell>{NETWORKS.find((network) => network.value === injected.network)?.label ?? injected.network}</TableCell>
                <TableCell className="text-right tabular-nums">{Math.round(injected.probability * 100)}%</TableCell>
                <TableCell className="text-slate-500">{formatDateTime(injected.expires_at)} UTC</TableCell>
                <TableCell className="text-right">
                  <Button
                    variant="ghost"
                    size="sm"
                    onClick={() => api.delete(`/testing/network/inject-failure/${injected.id}`).catch((cause: Error) => setFailure(cause.message))}
                  >
                    <Trash2 className="h-4 w-4" />
                    Remove
                  </Button>
                </TableCell>
              </TableRow>
            ))}
          </Listing>
        </TabsContent>
        <TabsContent value="jobs"><Jobs /></TabsContent>
      </Tabs>

      {dialog === 'advance' && (
        <FormModal
          title="Advance time"
          submitLabel="Advance"
          onClose={close}
          onSubmit={async (value) => {
            const result = await api.post<{ events_triggered: string[] }>('/testing/time/advance', {
              advance_by: value('by'),
              run_jobs: value('jobs') === 'on',
            })
            setEvents(result.events_triggered)
          }}
        >
          <Select label="Move forward by" name="by" options={STEPS} />
          <label className="flex items-start gap-2 text-sm">
            <input type="checkbox" name="jobs" defaultChecked className="mt-0.5 rounded border-slate-300 text-purple-600 focus:ring-purple-500" />
            Run each day's end-of-day jobs: ACH, settlement, interest, loans, fees and reports
          </label>
        </FormModal>
      )}
      {dialog === 'inject' && (
        <FormModal
          title="Inject failure"
          submitLabel="Inject failure"
          danger
          onClose={close}
          onSubmit={(value) =>
            api.post('/testing/network/inject-failure', {
              network: value('network'),
              failure_type: value('type'),
              probability: Number(value('chance')) / 100,
              duration_seconds: Number(value('minutes')) * 60,
            })
          }
        >
          <div className="grid grid-cols-2 gap-4">
            <Select label="Network" name="network" options={NETWORKS} />
            <Select label="Failure" name="type" options={FAILURES.map((value) => ({ value, label: humanize(value) }))} />
            <Input label="Chance (%)" name="chance" type="number" min="1" max="100" defaultValue="50" required />
            <Input label="Minutes, bank time" name="minutes" type="number" min="1" defaultValue="60" required />
          </div>
        </FormModal>
      )}
      {dialog === 'reset' && (
        <FormModal
          title="Reset the bank"
          submitLabel="Delete everything and reset"
          danger
          onClose={close}
          onSubmit={(value) => api.post('/testing/reset', { seed_scenario: value('scenario'), preserve_agents: true })}
        >
          <Alert variant="error">
            Deletes every customer, account and transaction, and returns the clock to real time. Agents and their tokens are kept. This cannot be undone.
          </Alert>
          <Select label="Start with" name="scenario" options={SCENARIOS} />
        </FormModal>
      )}
    </div>
  )
}

const JOBS = [
  'EXPIRE_AUTHORIZATIONS', 'EXPIRE_CARDS', 'PROCESS_ACH_BATCHES', 'SETTLE_MERCHANTS', 'ACCRUE_INTEREST',
  'ADVANCE_LOAN_CYCLE', 'AGGREGATE_CTR', 'DETECT_STRUCTURING', 'CAPITALIZE_INTEREST', 'ASSESS_MONTHLY_FEES',
  'GENERATE_STATEMENTS',
]

function Jobs() {
  const [running, setRunning] = useState(false)
  const { data, loading, error } = useQuery<{ runs: JobRun[] }>('/operations/jobs?limit=100')
  const runs = data?.runs ?? []
  return (
    <div className="space-y-4">
      <div className="flex justify-end">
        <Button variant="outline" onClick={() => setRunning(true)}><Play className="h-4 w-4" />Run a job</Button>
      </div>
      {running && (
        <FormModal
          title="Run a job"
          description="For a day that has already ended"
          submitLabel="Run job"
          onClose={() => setRunning(false)}
          onSubmit={async (value) => {
            const run = await api.post<JobRun>('/operations/jobs', {
              job_name: value('job'),
              business_date: value('day'),
              force: value('again') === 'on',
            })
            if (run.status === 'FAILED') throw new Error(run.error ?? 'The job failed')
          }}
        >
          <Select label="Job" name="job" options={JOBS.map((value) => ({ value, label: humanize(value) }))} />
          <Input label="Day" name="day" type="date" hint="Blank means the last day that ended" />
          <label className="flex items-center gap-2 text-sm">
            <input type="checkbox" name="again" className="rounded border-slate-300 text-purple-600 focus:ring-purple-500" />
            Run it even if it already finished for that day
          </label>
        </FormModal>
      )}
      <Listing
      columns={['Day', 'Job', 'Records>', 'Failed>', 'Status', 'Error']}
      loading={loading}
      error={error}
      count={runs.length}
      empty={{ title: 'No jobs have run', description: 'They run nightly, or when you advance time.' }}
    >
      {runs.map((run) => (
        <TableRow key={run.id}>
          <TableCell className="whitespace-nowrap">{formatDate(run.business_date)}</TableCell>
          <TableCell>{humanize(run.job_name)}</TableCell>
          <TableCell className="text-right tabular-nums">{run.records_processed}</TableCell>
          <TableCell className="text-right tabular-nums">{run.records_failed}</TableCell>
          <TableCell><StatusBadge status={run.status} /></TableCell>
          <TableCell className="text-xs text-slate-500">{run.error}</TableCell>
        </TableRow>
      ))}
      </Listing>
    </div>
  )
}
