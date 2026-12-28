import { useState } from 'react'
import { Link } from 'react-router-dom'
import { ArrowDownLeft, ArrowUpRight, Plus } from 'lucide-react'
import { api, withParams } from '@/api/client'
import { PageHeader } from '@/components/layout/Header'
import { AccountPicker } from '@/components/Pickers'
import {
  Alert, Button, Filters, FormModal, Input, Listing, Select, StatusBadge, TableCell, TableRow, Tabs, TabsContent,
  TabsList, TabsTrigger,
} from '@/components/ui'
import { useQuery } from '@/hooks/useQuery'
import { formatAmount, formatCents, formatDate, humanize, toCents } from '@/lib/utils'
import type { AccountType, AchBatch, AchTransfer, Screening, WireTransfer } from '@/types'

const options = (values: string[]) => values.map((value) => ({ value, label: humanize(value) }))
const FUNDING: AccountType[] = ['CH', 'SV', 'MM', 'MC', 'TR']
const RETURN_CODES = [
  { value: 'R01', label: 'R01 Insufficient funds' },
  { value: 'R02', label: 'R02 Account closed' },
  { value: 'R03', label: 'R03 No account found' },
  { value: 'R08', label: 'R08 Payment stopped' },
  { value: 'R10', label: 'R10 Not authorized (60 days to return)' },
]

function AccountLink({ id }: { id: string }) {
  return <Link to={`/accounts/${id}`} className="whitespace-nowrap font-mono text-xs text-purple-700 hover:underline">{id}</Link>
}

export function Transfers() {
  return (
    <div className="space-y-6 animate-fade-in">
      <PageHeader title="Transfers" subtitle="Money to and from other banks, in FauxDollars" />
      <Tabs defaultValue="ach">
        <TabsList>
          <TabsTrigger value="ach">ACH</TabsTrigger>
          <TabsTrigger value="batches">ACH batches</TabsTrigger>
          <TabsTrigger value="wires">Wires</TabsTrigger>
        </TabsList>
        <TabsContent value="ach"><Ach /></TabsContent>
        <TabsContent value="batches"><Batches /></TabsContent>
        <TabsContent value="wires"><Wires /></TabsContent>
      </Tabs>
    </div>
  )
}

function Ach() {
  const [status, setStatus] = useState('')
  const [creating, setCreating] = useState(false)
  const [action, setAction] = useState<{ kind: 'cancel' | 'return'; transfer: AchTransfer } | null>(null)
  const { data, loading, error } = useQuery<{ transfers: AchTransfer[] }>(withParams('/transfers/ach', { status, limit: 200 }))
  const transfers = data?.transfers ?? []
  const close = () => setAction(null)

  return (
    <div className="space-y-4">
      <Filters>
        <Select aria-label="Status" value={status} onChange={(e) => setStatus(e.target.value)} options={[{ value: '', label: 'All statuses' }, ...options(['PENDING', 'SUBMITTED', 'SETTLED', 'RETURNED', 'CANCELED', 'FAILED'])]} />
        <Button className="ml-auto" onClick={() => setCreating(true)}><Plus className="h-4 w-4" />New ACH transfer</Button>
      </Filters>
      <Listing
        columns={['Other party', 'Account', 'Amount>', 'Settles', 'Status', '']}
        loading={loading}
        error={error}
        count={transfers.length}
        empty={{ title: 'No ACH transfers', description: 'They settle on the next banking day, once the end-of-day jobs run.' }}
      >
        {transfers.map((transfer) => {
          const out = transfer.direction === 'CREDIT'
          const Arrow = out ? ArrowUpRight : ArrowDownLeft
          return (
            <TableRow key={transfer.id}>
              <TableCell>
                <p className="font-medium">{transfer.counterparty.name}</p>
                <p className="text-xs text-slate-500">Bank {transfer.counterparty.routing_number}, account ending {transfer.counterparty.account_last4}</p>
              </TableCell>
              <TableCell><AccountLink id={transfer.account_id} /></TableCell>
              <TableCell className="whitespace-nowrap text-right font-medium tabular-nums">
                <Arrow className="mr-1 inline h-4 w-4" aria-label={out ? 'Sent' : 'Collected'} />
                {formatAmount(transfer.amount)}
              </TableCell>
              <TableCell className="whitespace-nowrap text-slate-500">{formatDate(transfer.effective_date)}</TableCell>
              <TableCell>
                <StatusBadge status={transfer.status} />
                {transfer.return_code && <p className="mt-1 text-xs text-slate-500">{transfer.return_code}: {transfer.return_reason}</p>}
              </TableCell>
              <TableCell className="text-right">
                {transfer.status === 'PENDING' && <Button variant="ghost" size="sm" onClick={() => setAction({ kind: 'cancel', transfer })}>Cancel</Button>}
                {transfer.status === 'SETTLED' && <Button variant="ghost" size="sm" onClick={() => setAction({ kind: 'return', transfer })}>Return</Button>}
              </TableCell>
            </TableRow>
          )
        })}
      </Listing>

      {creating && (
        <FormModal
          title="New ACH transfer"
          submitLabel="Create transfer"
          size="xl"
          onClose={() => setCreating(false)}
          onSubmit={(value) =>
            api.post('/transfers/ach', {
              account_id: value('account'),
              direction: value('direction'),
              settlement_speed: value('speed'),
              amount: { value: toCents(value('amount') ?? ''), currency: 'FXUSD' },
              counterparty: { name: value('name'), routing_number: value('routing'), account_last4: value('last4') },
              company_entry_description: value('description'),
            })
          }
        >
          <div className="grid grid-cols-3 gap-4">
            <Select label="Direction" name="direction" options={[{ value: 'CREDIT', label: 'Send money' }, { value: 'DEBIT', label: 'Collect money' }]} />
            <Select label="Speed" name="speed" options={[{ value: 'STANDARD', label: 'Next banking day' }, { value: 'SAME_DAY', label: 'Same day' }]} />
            <Input label="Amount (F$)" name="amount" type="number" min="0.01" step="0.01" required />
          </div>
          <AccountPicker label="Account" name="account" types={FUNDING} currency="FXUSD" />
          <Input label="Other party" name="name" maxLength={128} required />
          <div className="grid grid-cols-3 gap-4">
            <Input label="Routing number" name="routing" inputMode="numeric" pattern="\d{9}" placeholder="021000021" required />
            <Input label="Account, last 4" name="last4" minLength={4} maxLength={4} required />
            <Input label="Description" name="description" maxLength={10} placeholder="PAYROLL" />
          </div>
        </FormModal>
      )}
      {action?.kind === 'cancel' && (
        <FormModal title="Cancel this transfer?" submitLabel="Cancel transfer" danger onClose={close} onSubmit={() => api.post(`/transfers/ach/${action.transfer.id}/cancel`)}>
          <p className="text-sm text-slate-600">
            {action.transfer.direction === 'CREDIT' ? `${formatAmount(action.transfer.amount)} goes back to the account.` : 'Nothing has been collected yet.'}
          </p>
        </FormModal>
      )}
      {action?.kind === 'return' && (
        <FormModal
          title="Return transfer"
          description="Acts as the other bank sending it back. A return fee is charged."
          submitLabel="Return transfer"
          danger
          onClose={close}
          onSubmit={(value) => api.post(`/transfers/ach/${action.transfer.id}/return`, { return_code: value('code') })}
        >
          <Select label="Reason" name="code" options={RETURN_CODES} hint="Most reasons must be used within two banking days" />
        </FormModal>
      )}
    </div>
  )
}

function Batches() {
  const { data, loading, error } = useQuery<{ batches: AchBatch[] }>('/transfers/ach/batches?limit=200')
  const batches = data?.batches ?? []
  return (
    <Listing columns={['Settles', 'Speed', 'Transfers>', 'Sent>', 'Collected>', 'Status']} loading={loading} error={error} count={batches.length} empty={{ title: 'No batches yet' }}>
      {batches.map((batch) => (
        <TableRow key={batch.id}>
          <TableCell>{formatDate(batch.effective_date)}</TableCell>
          <TableCell>{humanize(batch.settlement_speed)}</TableCell>
          <TableCell className="text-right tabular-nums">{batch.entry_count}</TableCell>
          <TableCell className="text-right tabular-nums">{formatCents(batch.total_credits)}</TableCell>
          <TableCell className="text-right tabular-nums">{formatCents(batch.total_debits)}</TableCell>
          <TableCell><StatusBadge status={batch.status} /></TableCell>
        </TableRow>
      ))}
    </Listing>
  )
}

function Wires() {
  const [status, setStatus] = useState('')
  const [creating, setCreating] = useState(false)
  const [action, setAction] = useState<{ kind: 'review' | 'release' | 'recall'; wire: WireTransfer } | null>(null)
  const { data, loading, error } = useQuery<{ transfers: WireTransfer[] }>(withParams('/transfers/wire', { status, limit: 200 }))
  const wires = data?.transfers ?? []
  const close = () => setAction(null)

  return (
    <div className="space-y-4">
      <Filters>
        <Select aria-label="Status" value={status} onChange={(e) => setStatus(e.target.value)} options={[{ value: '', label: 'All statuses' }, ...options(['SCREENING', 'PENDING', 'SETTLED', 'REJECTED', 'RECALLED'])]} />
        <Button className="ml-auto" onClick={() => setCreating(true)}><Plus className="h-4 w-4" />New wire</Button>
      </Filters>
      <Listing
        columns={['Beneficiary', 'Account', 'Amount>', 'Fee>', 'Value date', 'Status', '']}
        loading={loading}
        error={error}
        count={wires.length}
        empty={{ title: 'No wires', description: 'A wire settles at once, unless the beneficiary resembles a name on the sanctions list.' }}
      >
        {wires.map((wire) => (
          <TableRow key={wire.id}>
            <TableCell>
              <p className="font-medium">{wire.beneficiary.name}</p>
              <p className="text-xs text-slate-500">{wire.beneficiary.bank_name}, {wire.beneficiary.country}, account ending {wire.beneficiary.account_number_last4}</p>
            </TableCell>
            <TableCell><AccountLink id={wire.account_id} /></TableCell>
            <TableCell className="text-right font-medium tabular-nums">{formatAmount(wire.amount)}</TableCell>
            <TableCell className="text-right tabular-nums text-slate-600">{formatAmount(wire.fee)}</TableCell>
            <TableCell className="whitespace-nowrap text-slate-500">{formatDate(wire.value_date)}</TableCell>
            <TableCell>
              <StatusBadge status={wire.status} />
              {wire.rejection_reason && <p className="mt-1 text-xs text-slate-500">{wire.rejection_reason}</p>}
            </TableCell>
            <TableCell className="text-right">
              {wire.status === 'SCREENING' && <Button variant="ghost" size="sm" onClick={() => setAction({ kind: 'review', wire })}>Review match</Button>}
              {wire.status === 'PENDING' && <Button variant="ghost" size="sm" onClick={() => setAction({ kind: 'release', wire })}>Send now</Button>}
              {wire.status === 'SETTLED' && <Button variant="ghost" size="sm" onClick={() => setAction({ kind: 'recall', wire })}>Recall</Button>}
            </TableCell>
          </TableRow>
        ))}
      </Listing>

      {creating && <NewWire onClose={() => setCreating(false)} />}
      {action?.kind === 'review' && <ReviewWire wire={action.wire} onClose={close} />}
      {action?.kind === 'release' && (
        <FormModal title="Send this wire?" submitLabel="Send wire" onClose={close} onSubmit={() => api.post(`/transfers/wire/${action.wire.id}/release`)}>
          <p className="text-sm text-slate-600">It cleared screening but could not be sent at the time. {formatAmount(action.wire.amount)} will go to {action.wire.beneficiary.name}.</p>
        </FormModal>
      )}
      {action?.kind === 'recall' && (
        <FormModal title="Recall wire" description="The principal comes back; the fee does not" submitLabel="Recall wire" danger onClose={close} onSubmit={(value) => api.post(`/transfers/wire/${action.wire.id}/recall`, { reason: value('reason') })}>
          <Input label="Reason" name="reason" maxLength={256} required />
        </FormModal>
      )}
    </div>
  )
}

function NewWire({ onClose }: { onClose: () => void }) {
  const [type, setType] = useState('DOMESTIC')
  const domestic = type === 'DOMESTIC'
  return (
    <FormModal
      title="New wire"
      description="A settled wire is final unless it is recalled"
      submitLabel="Send wire"
      size="xl"
      onClose={onClose}
      onSubmit={(value) =>
        api.post('/transfers/wire', {
          account_id: value('account'),
          wire_type: type,
          amount: { value: toCents(value('amount') ?? ''), currency: 'FXUSD' },
          beneficiary: {
            name: value('name'),
            bank_name: value('bank'),
            account_number_last4: value('last4'),
            routing_number: value('routing'),
            swift_bic: value('swift')?.toUpperCase(),
            country: value('country')?.toUpperCase(),
          },
          purpose: value('purpose'),
        })
      }
    >
      <div className="grid grid-cols-2 gap-4">
        <Select label="Type" value={type} onChange={(e) => setType(e.target.value)} options={options(['DOMESTIC', 'INTERNATIONAL'])} />
        <Input label="Amount (F$)" name="amount" type="number" min="0.01" step="0.01" required />
      </div>
      <AccountPicker label="From account" name="account" types={FUNDING} currency="FXUSD" />
      <div className="grid grid-cols-2 gap-4">
        <Input label="Beneficiary" name="name" maxLength={128} required />
        <Input label="Beneficiary's bank" name="bank" maxLength={128} required />
      </div>
      <div className="grid grid-cols-2 gap-4">
        {domestic ? (
          <Input label="Routing number" name="routing" inputMode="numeric" pattern="\d{9}" placeholder="021000021" required />
        ) : (
          <Input label="SWIFT code" name="swift" pattern="[A-Za-z0-9]{8}([A-Za-z0-9]{3})?" required />
        )}
        <Input label="Account, last 4" name="last4" minLength={4} maxLength={4} required />
      </div>
      {!domestic && <Input label="Country code" name="country" pattern="[A-Za-z]{2}" maxLength={2} placeholder="GB" required />}
      <Input label="Purpose" name="purpose" maxLength={256} />
    </FormModal>
  )
}

/** Decide a possible sanctions match, then send or refuse the wire to suit. */
function ReviewWire({ wire, onClose }: { wire: WireTransfer; onClose: () => void }) {
  const { data } = useQuery<{ screenings: Screening[] }>('/regulatory/screenings?limit=200')
  const screening = data?.screenings.find((item) => item.id === wire.screening_id)
  return (
    <FormModal
      title="Review possible match"
      description={`${formatAmount(wire.amount)} to ${wire.beneficiary.name}`}
      submitLabel="Save decision"
      onClose={onClose}
      onSubmit={async (value) => {
        const cleared = value('decision') === 'FALSE_POSITIVE'
        const notes = value('notes')
        await api.post(`/regulatory/screenings/${wire.screening_id}/review`, { decision: value('decision'), notes })
        await api.post(`/transfers/wire/${wire.id}/${cleared ? 'release' : 'reject'}`, cleared ? {} : { reason: `Sanctions match: ${notes}`.slice(0, 256) })
      }}
    >
      {screening?.matches.map((match) => (
        <Alert key={match.matched_name} variant="warning">
          {Math.round(match.score * 100)}% like {match.matched_name}{match.program && ` (${match.program})`}
        </Alert>
      ))}
      <Select
        label="Decision"
        name="decision"
        options={[{ value: 'FALSE_POSITIVE', label: 'A different person: send the wire' }, { value: 'CONFIRMED_MATCH', label: 'A true match: refuse the wire' }]}
      />
      <Input label="Why" name="notes" maxLength={500} required />
    </FormModal>
  )
}
