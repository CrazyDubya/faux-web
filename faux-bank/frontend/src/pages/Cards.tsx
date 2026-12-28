import { useState } from 'react'
import { Link } from 'react-router-dom'
import { CreditCard, Plus } from 'lucide-react'
import { api, withParams } from '@/api/client'
import { PageHeader } from '@/components/layout/Header'
import { AccountPicker } from '@/components/Pickers'
import {
  Alert, Button, Facts, Filters, FormModal, Input, Listing, Modal, Select, StatusBadge, TableCell, TableRow,
} from '@/components/ui'
import { useQuery } from '@/hooks/useQuery'
import { formatAmount, formatCents, humanize, toCents } from '@/lib/utils'
import type { AccountType, Amount, CardIssue, IssuedCard } from '@/types'

const options = (values: string[]) => values.map((value) => ({ value, label: humanize(value) }))
const PRODUCT_ACCOUNTS: Record<string, AccountType[]> = {
  DEBIT: ['CH', 'SV', 'MM'],
  CREDIT: ['CC', 'LC'],
  PREPAID: ['CH'],
}
const NETWORKS = [{ value: 'FAUXVISA', label: 'FauxVisa' }, { value: 'FAUXMASTER', label: 'FauxMaster' }]
const BLOCK_REASONS = ['CARDHOLDER_REQUEST', 'LOST', 'STOLEN', 'FRAUD_SUSPECTED', 'DAMAGED', 'COMPROMISED']

type Action = 'activate' | 'limits' | 'pin' | 'block' | 'unblock' | 'replace'

export function Cards() {
  const [status, setStatus] = useState('')
  const [issuing, setIssuing] = useState(false)
  const [selectedId, setSelectedId] = useState('')
  const [action, setAction] = useState<Action | null>(null)
  const [issued, setIssued] = useState<CardIssue | null>(null)
  const { data, loading, error } = useQuery<{ cards: IssuedCard[] }>(withParams('/cards', { status, limit: 200 }))
  const cards = data?.cards ?? []
  const [selected, setSelected] = useState<IssuedCard | null>(null)
  // After an action the list reloads; show the card as it now stands.
  const card = cards.find((item) => item.id === selectedId) ?? (selectedId ? selected : null)
  const closeCard = () => setSelectedId('')

  return (
    <div className="space-y-6 animate-fade-in">
      <PageHeader
        title="Cards"
        subtitle="Issue cards and control how they can be used"
        actions={<Button onClick={() => setIssuing(true)}><Plus className="h-4 w-4" />Issue card</Button>}
      />
      <Filters>
        <Select aria-label="Status" value={status} onChange={(e) => setStatus(e.target.value)} options={[{ value: '', label: 'All statuses' }, ...options(['ISSUED', 'ACTIVE', 'SUSPENDED', 'EXPIRED', 'CLOSED'])]} />
      </Filters>
      <Listing
        columns={['Card', 'Cardholder', 'Account', 'Daily limit>', 'Expires', 'Status', '']}
        loading={loading}
        error={error}
        count={cards.length}
        empty={{ title: 'No cards', description: "Issue one on a verified customer's account." }}
      >
        {cards.map((item) => (
          <TableRow key={item.id}>
            <TableCell>
              <p className="flex items-center gap-2 font-medium"><CreditCard className="h-4 w-4 text-purple-600" />•••• {item.last4}</p>
              <p className="text-xs text-slate-500">{humanize(item.form_factor)} {item.product.toLowerCase()}</p>
            </TableCell>
            <TableCell>{item.cardholder_name}</TableCell>
            <TableCell><Link to={`/accounts/${item.account_id}`} className="whitespace-nowrap font-mono text-xs text-purple-700 hover:underline">{item.account_id}</Link></TableCell>
            <TableCell className="text-right tabular-nums">{formatCents(item.controls.daily_limit)}</TableCell>
            <TableCell className="tabular-nums">{String(item.expiry_month).padStart(2, '0')}/{item.expiry_year}</TableCell>
            <TableCell><StatusBadge status={item.status} /></TableCell>
            <TableCell className="text-right">
              <Button variant="ghost" size="sm" aria-label={`Manage card ending ${item.last4}`} onClick={() => { setSelected(item); setSelectedId(item.id) }}>Manage</Button>
            </TableCell>
          </TableRow>
        ))}
      </Listing>

      {issuing && <IssueCard onClose={() => setIssuing(false)} onIssued={setIssued} />}
      {card && !action && !issued && <CardDetails card={card} onAction={setAction} onClose={closeCard} />}
      {card && action && (
        <CardAction kind={action} card={card} onClose={() => setAction(null)} onReplaced={(result) => { closeCard(); setIssued(result) }} />
      )}
      {issued && <CardSecrets issued={issued} onClose={() => setIssued(null)} />}
    </div>
  )
}

function IssueCard({ onClose, onIssued }: { onClose: () => void; onIssued: (result: CardIssue) => void }) {
  const [product, setProduct] = useState('DEBIT')
  return (
    <FormModal
      title="Issue card"
      submitLabel="Issue card"
      size="xl"
      onClose={onClose}
      onSubmit={async (value) => {
        onIssued(
          await api.post<CardIssue>('/cards', {
            account_id: value('account'),
            product,
            form_factor: value('form'),
            network: value('network'),
            cardholder_name: value('holder'),
            credit_limit: product === 'CREDIT' ? toCents(value('credit') ?? '') : undefined,
            controls: { single_transaction_limit: toCents(value('single') ?? ''), daily_limit: toCents(value('daily') ?? '') },
          })
        )
      }}
    >
      <div className="grid grid-cols-3 gap-4">
        <Select label="Product" value={product} onChange={(e) => setProduct(e.target.value)} options={options(Object.keys(PRODUCT_ACCOUNTS))} />
        <Select label="Form" name="form" options={options(['VIRTUAL', 'PHYSICAL'])} />
        <Select label="Network" name="network" options={NETWORKS} />
      </div>
      <AccountPicker label="Account" name="account" types={PRODUCT_ACCOUNTS[product]} />
      <Input label="Name on card" name="holder" maxLength={64} required />
      <div className="grid grid-cols-3 gap-4">
        <Input label="Per payment (F$)" name="single" type="number" min="0.01" step="0.01" defaultValue="1000" required />
        <Input label="Per day (F$)" name="daily" type="number" min="0.01" step="0.01" defaultValue="5000" required />
        {product === 'CREDIT' && <Input label="Credit limit (F$)" name="credit" type="number" min="0.01" max="1000000" step="0.01" required />}
      </div>
    </FormModal>
  )
}

function CardSecrets({ issued: { card, secrets }, onClose }: { issued: CardIssue; onClose: () => void }) {
  return (
    <Modal open onClose={onClose} title="Card issued">
      <div className="space-y-4">
        <Alert variant="warning" title="Copy these details now">The full number and CVV are never stored, so they cannot be shown again.</Alert>
        <Facts
          items={[
            ['Card number', <span className="font-mono">{secrets.pan.replace(/(.{4})(?=.)/g, '$1 ')}</span>],
            ['Expires', secrets.expiry],
            ['CVV', <span className="font-mono">{secrets.cvv}</span>],
            ['Token for authorizations', <span className="font-mono text-xs">{card.token}</span>],
          ]}
        />
        {card.status === 'ISSUED' && <p className="text-sm text-slate-600">This physical card must be activated before it can be used.</p>}
        <div className="flex justify-end"><Button onClick={onClose}>Done</Button></div>
      </div>
    </Modal>
  )
}

function CardDetails({ card, onAction, onClose }: { card: IssuedCard; onAction: (action: Action) => void; onClose: () => void }) {
  const { data: spend } = useQuery<{ daily_spent: Amount; monthly_spent: Amount }>(`/cards/${card.id}/spend`)
  const { controls } = card
  const usable = card.status !== 'CLOSED' && card.status !== 'EXPIRED'
  const allowed = [
    'In person',
    controls.online_allowed && 'online',
    controls.atm_allowed && 'ATM',
    controls.international_allowed && 'abroad',
  ].filter(Boolean)
  const actions: [Action, string, boolean][] = [
    ['activate', 'Activate', card.status === 'ISSUED'],
    ['limits', 'Limits', usable],
    ['pin', card.pin_set ? 'Change PIN' : 'Set PIN', usable],
    ['unblock', 'Unblock', card.status === 'SUSPENDED'],
    ['block', 'Block', card.status === 'ACTIVE' || card.status === 'ISSUED'],
    ['replace', 'Replace', card.status !== 'CLOSED'],
  ]
  return (
    <Modal open onClose={onClose} title={`Card ending ${card.last4}`} description={card.cardholder_name} size="lg">
      <div className="space-y-6">
        <Facts
          items={[
            ['Status', <StatusBadge status={card.status} />],
            ...(card.block_reason ? [['Reason', humanize(card.block_reason)] as [string, string]] : []),
            ['Token', <span className="font-mono text-xs">{card.token}</span>],
            ['Per payment', `Up to ${formatCents(controls.single_transaction_limit)}`],
            ['Used today', `${spend ? formatAmount(spend.daily_spent) : '–'} of ${formatCents(controls.daily_limit)}`],
            ['Used this month', `${spend ? formatAmount(spend.monthly_spent) : '–'} of ${formatCents(controls.monthly_limit)}`],
            ['Works', allowed.join(', ')],
            ['Blocked categories', controls.blocked_merchant_categories.join(', ') || 'None'],
          ]}
        />
        <div className="flex flex-wrap justify-end gap-2">
          {actions.filter(([, , show]) => show).map(([kind, label]) => (
            <Button key={kind} size="sm" variant={kind === 'activate' ? 'primary' : 'outline'} onClick={() => onAction(kind)}>{label}</Button>
          ))}
        </div>
      </div>
    </Modal>
  )
}

function CardAction({ kind, card, onClose, onReplaced }: {
  kind: Action
  card: IssuedCard
  onClose: () => void
  onReplaced: (result: CardIssue) => void
}) {
  const path = `/cards/${card.id}`
  const description = `Card ending ${card.last4}`
  switch (kind) {
    case 'activate':
      return (
        <FormModal title="Activate card" description={card.cardholder_name} submitLabel="Activate" onClose={onClose} onSubmit={(value) => api.post(`${path}/activate`, { last4: value('last4') })}>
          <Input label="Last 4 digits, as printed on the card" name="last4" inputMode="numeric" minLength={4} maxLength={4} required />
        </FormModal>
      )
    case 'pin':
      return (
        <FormModal title="Set PIN" description={description} submitLabel="Save PIN" onClose={onClose} onSubmit={(value) => api.post(`${path}/pin`, { pin: value('pin') })}>
          <Input label="New PIN" name="pin" type="password" inputMode="numeric" pattern="\d{4}" autoComplete="off" hint="Four digits" required />
        </FormModal>
      )
    case 'unblock':
      return (
        <FormModal title="Unblock this card?" description={description} submitLabel="Unblock" onClose={onClose} onSubmit={() => api.post(`${path}/unblock`)}>
          <p className="text-sm text-slate-600">It returns to the state it was in before it was blocked.</p>
        </FormModal>
      )
    case 'block':
      return (
        <FormModal title="Block card" description={description} submitLabel="Block card" danger onClose={onClose} onSubmit={(value) => api.post(`${path}/block`, { reason: value('reason'), permanent: value('permanent') === 'on' })}>
          <Select label="Reason" name="reason" options={options(BLOCK_REASONS)} />
          <label className="flex items-center gap-2 text-sm">
            <input type="checkbox" name="permanent" className="rounded border-slate-300 text-purple-600 focus:ring-purple-500" />
            Close it for good
          </label>
        </FormModal>
      )
    case 'replace':
      return (
        <FormModal title="Replace card" description={`${description} is closed and a new number issued`} submitLabel="Replace card" danger onClose={onClose} onSubmit={async (value) => onReplaced(await api.post<CardIssue>(`${path}/replace`, { reason: value('reason') }))}>
          <Select label="Reason" name="reason" options={options(BLOCK_REASONS)} />
        </FormModal>
      )
    case 'limits': {
      const { controls } = card
      const toggle = (name: string, label: string, on: boolean) => (
        <label className="flex items-center gap-2 text-sm">
          <input type="checkbox" name={name} defaultChecked={on} className="rounded border-slate-300 text-purple-600 focus:ring-purple-500" />
          {label}
        </label>
      )
      const money = (name: string, label: string, cents: number) => (
        <Input label={label} name={name} type="number" min="0.01" step="0.01" defaultValue={cents / 100} required />
      )
      return (
        <FormModal
          title="Card limits"
          description={description}
          submitLabel="Save limits"
          size="lg"
          onClose={onClose}
          onSubmit={(value) =>
            api.patch(`${path}/controls`, {
              single_transaction_limit: toCents(value('single') ?? ''),
              daily_limit: toCents(value('daily') ?? ''),
              monthly_limit: toCents(value('monthly') ?? ''),
              online_allowed: value('online') === 'on',
              atm_allowed: value('atm') === 'on',
              international_allowed: value('abroad') === 'on',
              blocked_merchant_categories: (value('blocked') ?? '').split(/[\s,]+/).filter(Boolean),
            })
          }
        >
          <div className="grid grid-cols-3 gap-4">
            {money('single', 'Per payment (F$)', controls.single_transaction_limit)}
            {money('daily', 'Per day (F$)', controls.daily_limit)}
            {money('monthly', 'Per month (F$)', controls.monthly_limit)}
          </div>
          <div className="flex gap-6">
            {toggle('online', 'Online', controls.online_allowed)}
            {toggle('atm', 'ATM', controls.atm_allowed)}
            {toggle('abroad', 'Abroad', controls.international_allowed)}
          </div>
          <Input label="Blocked merchant categories" name="blocked" defaultValue={controls.blocked_merchant_categories.join(', ')} placeholder="7995" hint="Four-digit codes, separated by commas" />
        </FormModal>
      )
    }
  }
}
