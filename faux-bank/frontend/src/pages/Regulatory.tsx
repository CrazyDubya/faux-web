import { useState } from 'react'
import { FileWarning, UserSearch } from 'lucide-react'
import { api, withParams } from '@/api/client'
import { PageHeader } from '@/components/layout/Header'
import { CustomerPicker } from '@/components/Pickers'
import {
  Alert, Button, Filters, FormModal, Input, Listing, Select, StatusBadge, TableCell, TableRow, Tabs, TabsContent,
  TabsList, TabsTrigger,
} from '@/components/ui'
import { useQuery } from '@/hooks/useQuery'
import { formatAmount, formatDate, formatDateTime, humanize, toCents } from '@/lib/utils'
import type { CashReport, Screening, SuspicionReport } from '@/types'

const options = (values: string[]) => values.map((value) => ({ value, label: humanize(value) }))
const REPORT_STATUSES = [{ value: '', label: 'All statuses' }, ...options(['PENDING_REVIEW', 'FILED'])]
const ACTIVITIES = [
  'STRUCTURING', 'UNUSUAL_VELOCITY', 'RAPID_MOVEMENT_OF_FUNDS', 'UNAUTHORIZED_ACCESS', 'IDENTITY_THEFT',
  'SANCTIONS_EVASION', 'MONEY_LAUNDERING', 'TERRORIST_FINANCING', 'ELDER_FINANCIAL_EXPLOITATION', 'OTHER',
]

export function Regulatory() {
  return (
    <div className="space-y-6 animate-fade-in">
      <PageHeader title="Regulatory" subtitle="Reports to file, and names checked against the sanctions list" />
      <Tabs defaultValue="cash">
        <TabsList>
          <TabsTrigger value="cash">Cash reports</TabsTrigger>
          <TabsTrigger value="suspicion">Suspicious activity</TabsTrigger>
          <TabsTrigger value="screenings">Sanctions checks</TabsTrigger>
        </TabsList>
        <TabsContent value="cash"><CashReports /></TabsContent>
        <TabsContent value="suspicion"><SuspicionReports /></TabsContent>
        <TabsContent value="screenings"><Screenings /></TabsContent>
      </Tabs>
    </div>
  )
}

function FileReport({ path, onClose }: { path: string; onClose: () => void }) {
  return (
    <FormModal title="File report" description="A filed report cannot be changed" submitLabel="File report" onClose={onClose} onSubmit={(value) => api.post(`${path}/file`, { notes: value('notes') })}>
      <Input label="Notes" name="notes" maxLength={2000} />
    </FormModal>
  )
}

function CashReports() {
  const [status, setStatus] = useState('')
  const [filing, setFiling] = useState('')
  const { data, loading, error } = useQuery<{ reports: CashReport[] }>(withParams('/regulatory/ctrs', { status, limit: 200 }))
  const reports = data?.reports ?? []
  return (
    <div className="space-y-4">
      <Filters><Select aria-label="Status" value={status} onChange={(e) => setStatus(e.target.value)} options={REPORT_STATUSES} /></Filters>
      <Listing
        columns={['Report', 'Day', 'Cash in>', 'Cash out>', 'File by', 'Status', '']}
        loading={loading}
        error={error}
        count={reports.length}
        empty={{ title: 'No cash reports', description: 'One is raised when a customer moves over F$10,000 in cash in a day, once the end-of-day jobs run.' }}
      >
        {reports.map((report) => (
          <TableRow key={report.id}>
            <TableCell>
              <p className="font-mono text-xs">{report.id}</p>
              <p className="font-mono text-xs text-slate-500">{report.customer_id}</p>
            </TableCell>
            <TableCell className="whitespace-nowrap">{formatDate(report.business_date)}</TableCell>
            <TableCell className="text-right tabular-nums">{formatAmount(report.cash_in)}</TableCell>
            <TableCell className="text-right tabular-nums">{formatAmount(report.cash_out)}</TableCell>
            <TableCell className="whitespace-nowrap text-slate-500">{formatDate(report.filing_deadline)}</TableCell>
            <TableCell><StatusBadge status={report.status} /></TableCell>
            <TableCell className="text-right">
              {report.status === 'PENDING_REVIEW' && <Button variant="ghost" size="sm" onClick={() => setFiling(report.id)}>File</Button>}
            </TableCell>
          </TableRow>
        ))}
      </Listing>
      {filing && <FileReport path={`/regulatory/ctrs/${filing}`} onClose={() => setFiling('')} />}
    </div>
  )
}

function SuspicionReports() {
  const [status, setStatus] = useState('')
  const [filing, setFiling] = useState('')
  const [creating, setCreating] = useState(false)
  const { data, loading, error } = useQuery<{ reports: SuspicionReport[] }>(withParams('/regulatory/sars', { status, limit: 200 }))
  const reports = data?.reports ?? []
  return (
    <div className="space-y-4">
      <Filters>
        <Select aria-label="Status" value={status} onChange={(e) => setStatus(e.target.value)} options={REPORT_STATUSES} />
        <Button className="ml-auto" onClick={() => setCreating(true)}><FileWarning className="h-4 w-4" />Report activity</Button>
      </Filters>
      <Listing
        columns={['Report', 'What happened', 'Amount>', 'When', 'File by', 'Status', '']}
        loading={loading}
        error={error}
        count={reports.length}
        empty={{ title: 'No suspicious activity reports', description: 'The end-of-day jobs raise one when cash appears to be split to avoid reporting.' }}
      >
        {reports.map((report) => (
          <TableRow key={report.id}>
            <TableCell>
              <p className="font-medium">{humanize(report.activity_type)}</p>
              <p className="whitespace-nowrap font-mono text-xs text-slate-500">{report.id}</p>
            </TableCell>
            <TableCell className="max-w-sm text-xs text-slate-600">{report.narrative}</TableCell>
            <TableCell className="text-right tabular-nums">{formatAmount(report.total_amount)}</TableCell>
            <TableCell className="text-slate-500">{formatDate(report.activity_start_date)} to {formatDate(report.activity_end_date)}</TableCell>
            <TableCell className="whitespace-nowrap text-slate-500">{formatDate(report.filing_deadline)}</TableCell>
            <TableCell><StatusBadge status={report.status} /></TableCell>
            <TableCell className="text-right">
              {report.status === 'PENDING_REVIEW' && <Button variant="ghost" size="sm" onClick={() => setFiling(report.id)}>File</Button>}
            </TableCell>
          </TableRow>
        ))}
      </Listing>
      {filing && <FileReport path={`/regulatory/sars/${filing}`} onClose={() => setFiling('')} />}
      {creating && (
        <FormModal
          title="Report suspicious activity"
          description="For F$5,000 or more"
          submitLabel="Create report"
          size="lg"
          onClose={() => setCreating(false)}
          onSubmit={(value) =>
            api.post('/regulatory/sars', {
              customer_id: value('customer'),
              suspect_identified: true,
              activity_type: value('activity'),
              amount: { value: toCents(value('amount') ?? ''), currency: 'FXUSD' },
              activity_start_date: value('start'),
              activity_end_date: value('end'),
              narrative: value('narrative'),
            })
          }
        >
          <CustomerPicker />
          <div className="grid grid-cols-2 gap-4">
            <Select label="Activity" name="activity" options={options(ACTIVITIES)} />
            <Input label="Amount (F$)" name="amount" type="number" min="5000" step="0.01" required />
            <Input label="First day" name="start" type="date" required />
            <Input label="Last day" name="end" type="date" required />
          </div>
          <Input label="What happened" name="narrative" maxLength={4000} required />
        </FormModal>
      )}
    </div>
  )
}

function Screenings() {
  const [status, setStatus] = useState('')
  const [checking, setChecking] = useState(false)
  const [reviewing, setReviewing] = useState<Screening | null>(null)
  const { data, loading, error } = useQuery<{ screenings: Screening[] }>(withParams('/regulatory/screenings', { status, limit: 200 }))
  const screenings = data?.screenings ?? []
  return (
    <div className="space-y-4">
      <Filters>
        <Select aria-label="Result" value={status} onChange={(e) => setStatus(e.target.value)} options={[{ value: '', label: 'All results' }, ...options(['CLEAR', 'POTENTIAL_MATCH', 'CONFIRMED_MATCH', 'FALSE_POSITIVE'])]} />
        <Button className="ml-auto" onClick={() => setChecking(true)}><UserSearch className="h-4 w-4" />Check a name</Button>
      </Filters>
      <Listing
        columns={['Name', 'Checked for', 'Closest match', 'Result', 'Date (UTC)', '']}
        loading={loading}
        error={error}
        count={screenings.length}
        empty={{ title: 'No names checked', description: 'New customers and transfer counterparties are checked automatically.' }}
      >
        {screenings.map((screening) => (
          <TableRow key={screening.id}>
            <TableCell className="font-medium">{screening.subject_name}</TableCell>
            <TableCell>{humanize(screening.context)}</TableCell>
            <TableCell>
              {screening.matches[0]
                ? <>{screening.matches[0].matched_name}<p className="text-xs text-slate-500">{Math.round(screening.matches[0].score * 100)}% alike, {screening.matches[0].list_type} list</p></>
                : <span className="text-slate-500">None</span>}
            </TableCell>
            <TableCell>
              <StatusBadge status={screening.status} />
              {screening.review_notes && <p className="mt-1 text-xs text-slate-500">{screening.review_notes}</p>}
            </TableCell>
            <TableCell className="whitespace-nowrap text-slate-500">{formatDateTime(screening.created_at)}</TableCell>
            <TableCell className="text-right">
              {screening.status === 'POTENTIAL_MATCH' && <Button variant="ghost" size="sm" onClick={() => setReviewing(screening)}>Review</Button>}
            </TableCell>
          </TableRow>
        ))}
      </Listing>
      {checking && (
        <FormModal title="Check a name" submitLabel="Check" onClose={() => setChecking(false)} onSubmit={(value) => api.post('/regulatory/screenings', { name: value('name') })}>
          <Input label="Name" name="name" maxLength={256} required />
        </FormModal>
      )}
      {reviewing && (
        <FormModal
          title="Review possible match"
          description={reviewing.subject_name}
          submitLabel="Save decision"
          onClose={() => setReviewing(null)}
          onSubmit={(value) => api.post(`/regulatory/screenings/${reviewing.id}/review`, { decision: value('decision'), notes: value('notes') })}
        >
          {reviewing.matches.map((match) => (
            <Alert key={match.matched_name} variant="warning">{Math.round(match.score * 100)}% like {match.matched_name}</Alert>
          ))}
          <Select label="Decision" name="decision" options={[{ value: 'FALSE_POSITIVE', label: 'A different person' }, { value: 'CONFIRMED_MATCH', label: 'A true match' }]} />
          <Input label="Why" name="notes" maxLength={2000} required />
          {reviewing.context === 'WIRE_TRANSFER' && <p className="text-sm text-slate-600">The wire stays held. Send or refuse it on the Transfers page.</p>}
        </FormModal>
      )}
    </div>
  )
}
