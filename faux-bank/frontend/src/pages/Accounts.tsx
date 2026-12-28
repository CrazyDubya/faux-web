import { useState } from 'react'
import { useNavigate } from 'react-router-dom'
import { Plus } from 'lucide-react'
import { api } from '@/api/client'
import { PageHeader } from '@/components/layout/Header'
import { CustomerPicker } from '@/components/Pickers'
import {
  Badge, Button, Filters, FormModal, Input, Listing, Pager, SearchInput, Select, StatusBadge, TableCell, TableRow,
} from '@/components/ui'
import { useDebounced, usePagedQuery } from '@/hooks/useQuery'
import { ACCOUNT_TYPES, CURRENCY_OPTIONS, OPENABLE, segmentOptions, typeOptions } from '@/lib/accounts'
import { formatAmount, formatDate, toCents } from '@/lib/utils'
import type { Account, AccountType, Page } from '@/types'

const STATUSES = [
  { value: '', label: 'All statuses' },
  { value: 'ACTIVE', label: 'Active' },
  { value: 'FROZEN', label: 'Frozen' },
  { value: 'CLOSED', label: 'Closed' },
]

export function Accounts() {
  const navigate = useNavigate()
  const [search, setSearch] = useState('')
  const [type, setType] = useState('')
  const [status, setStatus] = useState('')
  const [creating, setCreating] = useState(false)
  const { data, loading, error, page, onNext, onPrevious } = usePagedQuery<Page & { accounts: Account[] }>(
    '/accounts',
    { q: useDebounced(search), type, status }
  )
  const accounts = data?.accounts ?? []

  return (
    <div className="space-y-6 animate-fade-in">
      <PageHeader
        title="Accounts"
        subtitle="Every customer account; the bank's own ledger accounts are not listed"
        actions={
          <Button onClick={() => setCreating(true)}>
            <Plus className="h-4 w-4" />
            Open account
          </Button>
        }
      />

      <Filters>
        <SearchInput value={search} onChange={setSearch} placeholder="Search by account ID or customer" />
        <Select aria-label="Type" value={type} onChange={(e) => setType(e.target.value)} options={[{ value: '', label: 'All types' }, ...typeOptions(Object.keys(ACCOUNT_TYPES))]} />
        <Select aria-label="Status" value={status} onChange={(e) => setStatus(e.target.value)} options={STATUSES} />
      </Filters>

      <Listing
        columns={['Account', 'Customer', 'Type', 'Balance>', 'Available>', 'Status', 'Opened']}
        loading={loading}
        error={error}
        count={accounts.length}
        empty={{ title: 'No accounts found', description: 'Open an account, or change the search.' }}
      >
        {accounts.map((account) => (
          <TableRow key={account.id} className="cursor-pointer" onClick={() => navigate(`/accounts/${account.id}`)}>
            <TableCell>
              <p className="font-medium">{account.name || ACCOUNT_TYPES[account.type]}</p>
              <p className="whitespace-nowrap font-mono text-xs text-slate-500">{account.id}</p>
            </TableCell>
            <TableCell>{account.owner_name}</TableCell>
            <TableCell><Badge variant="purple">{ACCOUNT_TYPES[account.type]}</Badge></TableCell>
            <TableCell className={`text-right font-medium tabular-nums ${account.balances.ledger.value < 0 ? 'text-error-600' : ''}`}>
              {formatAmount(account.balances.ledger)}
            </TableCell>
            <TableCell className="text-right tabular-nums text-slate-600">{formatAmount(account.balances.available)}</TableCell>
            <TableCell><StatusBadge status={account.status} /></TableCell>
            <TableCell className="text-slate-500">{formatDate(account.created_at)}</TableCell>
          </TableRow>
        ))}
      </Listing>
      <Pager page={page} shown={accounts.length} total={data?.total} noun="accounts" onNext={onNext} onPrevious={onPrevious} />

      {creating && <OpenAccount onClose={() => setCreating(false)} onOpened={(id) => navigate(`/accounts/${id}`)} />}
    </div>
  )
}

function OpenAccount({ onClose, onOpened }: { onClose: () => void; onOpened: (id: string) => void }) {
  const [type, setType] = useState<AccountType>('CH')

  return (
    <FormModal
      title="Open account"
      submitLabel="Open account"
      onClose={onClose}
      onSubmit={async (value) => {
        const currency = value('currency')
        const deposit = value('deposit')
        const account = await api.post<Account>('/accounts', {
          type,
          segment: value('segment'),
          owner_id: value('owner'),
          name: value('name'),
          currency,
          initial_deposit: deposit ? { value: toCents(deposit), currency } : undefined,
        })
        onOpened(account.id)
      }}
    >
      <CustomerPicker name="owner" />
      <div className="grid grid-cols-2 gap-4">
        <Select label="Type" value={type} onChange={(e) => setType(e.target.value as AccountType)} options={typeOptions(Object.keys(OPENABLE))} />
        <Select label="Segment" name="segment" options={segmentOptions(OPENABLE[type]!)} />
      </div>
      <Input label="Account name" name="name" placeholder="Optional" />
      <div className="grid grid-cols-2 gap-4">
        <Select label="Currency" name="currency" options={CURRENCY_OPTIONS} />
        <Input label="Initial deposit" name="deposit" type="number" min="0.01" step="0.01" placeholder="Optional" />
      </div>
    </FormModal>
  )
}
