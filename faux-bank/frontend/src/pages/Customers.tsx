import { useState } from 'react'
import { ShieldCheck, UserPlus } from 'lucide-react'
import { api } from '@/api/client'
import { PageHeader } from '@/components/layout/Header'
import {
  Button, Filters, FormModal, Input, Listing, Pager, SearchInput, Select, StatusBadge, TableCell, TableRow,
} from '@/components/ui'
import { useDebounced, usePagedQuery } from '@/hooks/useQuery'
import { formatDate, humanize } from '@/lib/utils'
import type { Customer, Page } from '@/types'

const options = (label: string, values: string[]) => [
  { value: '', label },
  ...values.map((value) => ({ value, label: humanize(value) })),
]

export function Customers() {
  const [search, setSearch] = useState('')
  const [type, setType] = useState('')
  const [identity, setIdentity] = useState('')
  const [creating, setCreating] = useState(false)
  const [verifying, setVerifying] = useState<Customer | null>(null)
  const { data, loading, error, page, onNext, onPrevious } = usePagedQuery<Page & { customers: Customer[] }>(
    '/customers',
    { q: useDebounced(search), type, cip_status: identity }
  )
  const customers = data?.customers.filter((customer) => customer.type !== 'SYSTEM') ?? []

  return (
    <div className="space-y-6 animate-fade-in">
      <PageHeader
        title="Customers"
        subtitle="A customer's identity must be verified before money can leave the bank"
        actions={
          <Button onClick={() => setCreating(true)}>
            <UserPlus className="h-4 w-4" />
            Add customer
          </Button>
        }
      />

      <Filters>
        <SearchInput value={search} onChange={setSearch} placeholder="Search by name, email or ID" />
        <Select aria-label="Type" value={type} onChange={(e) => setType(e.target.value)} options={options('All types', ['INDIVIDUAL', 'BUSINESS'])} />
        <Select aria-label="Identity" value={identity} onChange={(e) => setIdentity(e.target.value)} options={options('Any identity status', ['NOT_STARTED', 'PENDING', 'VERIFIED', 'FAILED'])} />
      </Filters>

      <Listing
        columns={['Customer', 'Type', 'Identity', 'Risk', 'Status', 'Added', '']}
        loading={loading}
        error={error}
        count={customers.length}
        empty={{ title: 'No customers found', description: 'Add a customer to open accounts for them.' }}
      >
        {customers.map((customer) => (
          <TableRow key={customer.id}>
            <TableCell>
              <p className="font-medium">{customer.name}</p>
              <p className="whitespace-nowrap font-mono text-xs text-slate-500">{customer.id}</p>
            </TableCell>
            <TableCell>{humanize(customer.type)}</TableCell>
            <TableCell><StatusBadge status={customer.cip_status} /></TableCell>
            <TableCell>
              <StatusBadge status={customer.risk_rating} />
              {customer.pep_status && <span className="ml-2 text-xs text-slate-500">PEP</span>}
            </TableCell>
            <TableCell><StatusBadge status={customer.status} /></TableCell>
            <TableCell className="text-slate-500">{formatDate(customer.created_at)}</TableCell>
            <TableCell className="text-right">
              {customer.cip_status !== 'VERIFIED' && (
                <Button variant="ghost" size="sm" onClick={() => setVerifying(customer)}>
                  <ShieldCheck className="h-4 w-4" />
                  Verify
                </Button>
              )}
            </TableCell>
          </TableRow>
        ))}
      </Listing>
      <Pager page={page} shown={customers.length} noun="customers" onNext={onNext} onPrevious={onPrevious} />

      {creating && <CreateCustomer onClose={() => setCreating(false)} />}
      {verifying && <VerifyIdentity customer={verifying} onClose={() => setVerifying(null)} />}
    </div>
  )
}

function CreateCustomer({ onClose }: { onClose: () => void }) {
  const [type, setType] = useState('INDIVIDUAL')
  const individual = type === 'INDIVIDUAL'
  return (
    <FormModal
      title="Add customer"
      description="New customers are screened against the sanctions list"
      submitLabel="Add customer"
      onClose={onClose}
      onSubmit={(value) =>
        api.post('/customers', {
          type,
          email: value('email'),
          tax_id: value('tax_id'),
          ...(individual
            ? {
                name: `${value('first')} ${value('last')}`,
                legal_first_name: value('first'),
                legal_last_name: value('last'),
                date_of_birth: value('dob'),
              }
            : { name: value('name'), entity_type: value('entity_type') }),
        })
      }
    >
      <Select label="Type" value={type} onChange={(e) => setType(e.target.value)} options={options('', ['INDIVIDUAL', 'BUSINESS']).slice(1)} />
      {individual ? (
        <>
          <div className="grid grid-cols-2 gap-4">
            <Input label="First name" name="first" required />
            <Input label="Last name" name="last" required />
          </div>
          <Input label="Date of birth" name="dob" type="date" />
        </>
      ) : (
        <>
          <Input label="Business name" name="name" required />
          <Select label="Entity type" name="entity_type" options={ENTITY_TYPES} />
        </>
      )}
      <Input label="Email" name="email" type="email" />
      <Input label="Tax ID" name="tax_id" minLength={9} hint="Only the last four digits are kept" />
    </FormModal>
  )
}

const ENTITY_TYPES = [
  { value: 'LLC', label: 'LLC' },
  { value: 'C_CORP', label: 'C corporation' },
  { value: 'S_CORP', label: 'S corporation' },
  { value: 'PARTNERSHIP', label: 'Partnership' },
  { value: 'SOLE_PROPRIETORSHIP', label: 'Sole proprietorship' },
  { value: 'NONPROFIT', label: 'Nonprofit' },
  { value: 'TRUST', label: 'Trust' },
]

function VerifyIdentity({ customer, onClose }: { customer: Customer; onClose: () => void }) {
  return (
    <FormModal
      title="Verify identity"
      description={`Record the identity check for ${customer.name}`}
      submitLabel="Save result"
      onClose={onClose}
      onSubmit={(value) =>
        api.post(`/customers/${customer.id}/cip`, {
          verified: value('result') === 'verified',
          identification: {
            type: value('type'),
            issuing_region: value('region'),
            last4: value('last4'),
          },
          notes: value('notes'),
        })
      }
    >
      <Select label="Document" name="type" options={DOCUMENTS} />
      <div className="grid grid-cols-2 gap-4">
        <Input label="Issued by" name="region" placeholder="NY" required />
        <Input label="Last 4 of number" name="last4" minLength={4} maxLength={4} required />
      </div>
      <Select
        label="Result"
        name="result"
        options={[{ value: 'verified', label: 'Identity verified' }, { value: 'failed', label: 'Could not verify' }]}
      />
      <Input label="Notes" name="notes" />
    </FormModal>
  )
}

const DOCUMENTS = [
  { value: 'PASSPORT', label: 'Passport' },
  { value: 'DRIVERS_LICENSE', label: "Driver's license" },
  { value: 'STATE_ID', label: 'State ID' },
]
