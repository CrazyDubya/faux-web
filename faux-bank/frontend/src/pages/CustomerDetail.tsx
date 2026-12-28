import { useState } from 'react'
import { Link, useParams } from 'react-router-dom'
import { ArrowLeft, Gauge, Plus, ShieldCheck } from 'lucide-react'
import { api, withParams } from '@/api/client'
import { PageHeader } from '@/components/layout/Header'
import { VerifyIdentity } from '@/components/VerifyIdentity'
import {
  Alert, Button, Card, CardContent, CardHeader, CardTitle, Facts, FormModal, Input, Listing, PageLoader, Select,
  StatusBadge, TableCell, TableRow,
} from '@/components/ui'
import { useQuery } from '@/hooks/useQuery'
import { ACCOUNT_TYPES } from '@/lib/accounts'
import { formatAmount, formatDate, humanize } from '@/lib/utils'
import type { Account, BeneficialOwner, Customer, OwnershipCheck } from '@/types'

const RATINGS = ['LOW', 'MEDIUM', 'HIGH', 'PROHIBITED'].map((value) => ({ value, label: humanize(value) }))

export function CustomerDetail() {
  const { customerId = '' } = useParams()
  const [dialog, setDialog] = useState<'identity' | 'risk' | null>(null)
  const { data: customer, loading, error } = useQuery<Customer>(`/customers/${customerId}`)
  const { data: owned, loading: accountsLoading, error: accountsError } = useQuery<{ accounts: Account[] }>(
    withParams('/accounts', { owner_id: customerId, limit: 200 })
  )
  const accounts = owned?.accounts ?? []

  const back = (
    <Link to="/customers" className="mb-4 inline-flex items-center gap-1 text-sm text-slate-500 hover:text-purple-600">
      <ArrowLeft className="h-4 w-4" />
      All customers
    </Link>
  )
  if (loading) return <PageLoader />
  if (!customer) return <div>{back}<Alert variant="error" title="Could not load this customer">{error}</Alert></div>

  return (
    <div className="space-y-6 animate-fade-in">
      <div>
        {back}
        <PageHeader
          title={customer.name}
          subtitle={customer.id}
          actions={
            <div className="flex flex-wrap gap-2">
              {customer.cip_status !== 'VERIFIED' && (
                <Button onClick={() => setDialog('identity')}><ShieldCheck className="h-4 w-4" />Verify identity</Button>
              )}
              <Button variant="outline" onClick={() => setDialog('risk')}><Gauge className="h-4 w-4" />Change risk rating</Button>
            </div>
          }
        />
      </div>

      {customer.risk_rating === 'PROHIBITED' && (
        <Alert variant="error" title="Prohibited">This customer cannot send money, withdraw cash, borrow or hold cards.</Alert>
      )}

      <Card className="max-w-xl">
        <CardContent className="p-6">
          <Facts
            items={[
              ['Type', humanize(customer.type)],
              ['Status', <StatusBadge status={customer.status} />],
              ['Identity', <StatusBadge status={customer.cip_status} />],
              ['Risk rating', <StatusBadge status={customer.risk_rating} />],
              ['Politically exposed', customer.pep_status ? 'Yes' : 'No'],
              ['Email', customer.email ?? 'Not given'],
              ['Tax ID', customer.tax_id_last4 ? `Ends ${customer.tax_id_last4}` : 'Not given'],
              ['Added', formatDate(customer.created_at)],
            ]}
          />
        </CardContent>
      </Card>

      {customer.type === 'BUSINESS' && <Owners customerId={customer.id} />}

      <h2 className="text-lg font-semibold">Accounts</h2>
      <Listing columns={['Account', 'Type', 'Balance>', 'Status']} loading={accountsLoading} error={accountsError} count={accounts.length} empty={{ title: 'No accounts yet', description: 'Open one on the Accounts page.' }}>
        {accounts.map((account) => (
          <TableRow key={account.id}>
            <TableCell><Link to={`/accounts/${account.id}`} className="whitespace-nowrap font-mono text-xs text-purple-700 hover:underline">{account.id}</Link></TableCell>
            <TableCell>{ACCOUNT_TYPES[account.type]}</TableCell>
            <TableCell className="text-right tabular-nums">{formatAmount(account.balances.ledger)}</TableCell>
            <TableCell><StatusBadge status={account.status} /></TableCell>
          </TableRow>
        ))}
      </Listing>

      {dialog === 'identity' && <VerifyIdentity customer={customer} onClose={() => setDialog(null)} />}
      {dialog === 'risk' && (
        <FormModal
          title="Change risk rating"
          description="Each change is kept in the customer's history"
          submitLabel="Save rating"
          onClose={() => setDialog(null)}
          onSubmit={(value) =>
            api.post(`/customers/${customer.id}/risk-rating`, {
              risk_rating: value('rating'),
              reason: value('reason'),
              pep_status: value('pep') === 'on',
            })
          }
        >
          <Select label="Rating" name="rating" defaultValue={customer.risk_rating} options={RATINGS} hint="Prohibited stops money leaving the customer's accounts" />
          <label className="flex items-center gap-2 text-sm">
            <input type="checkbox" name="pep" defaultChecked={customer.pep_status} className="rounded border-slate-300 text-purple-600 focus:ring-purple-500" />
            Politically exposed person
          </label>
          <Input label="Reason" name="reason" maxLength={512} required />
        </FormModal>
      )}
    </div>
  )
}

/** The people behind a business, and whether enough of them are known. */
function Owners({ customerId }: { customerId: string }) {
  const path = `/customers/${customerId}/beneficial-owners`
  const [adding, setAdding] = useState(false)
  const [kind, setKind] = useState('OWNERSHIP')
  const [removing, setRemoving] = useState<BeneficialOwner | null>(null)
  const [failure, setFailure] = useState('')
  const { data, loading, error } = useQuery<{ check: OwnershipCheck; owners: BeneficialOwner[] }>(path)
  const owners = data?.owners ?? []
  const fullName = (owner: BeneficialOwner) => `${owner.legal_first_name} ${owner.legal_last_name}`

  const verify = (owner: BeneficialOwner) => {
    setFailure('')
    api.post(`${path}/${owner.id}/verify`).catch((cause: Error) => setFailure(cause.message))
  }

  return (
    <Card>
      <CardHeader className="flex-row flex-wrap items-center justify-between gap-2">
        <CardTitle>Owners and control</CardTitle>
        <Button variant="outline" size="sm" onClick={() => { setKind('OWNERSHIP'); setAdding(true) }}><Plus className="h-4 w-4" />Add person</Button>
      </CardHeader>
      <CardContent className="space-y-4">
        <p className="text-sm text-slate-600">List everyone who owns 25% or more, and one person who runs the business.</p>
        {failure && <Alert variant="error" onClose={() => setFailure('')}>{failure}</Alert>}
        {data?.check.complete && <Alert variant="success">Ownership is fully disclosed and verified.</Alert>}
        {data && !data.check.complete && <Alert variant="warning" title="Still needed">{data.check.issues.join('. ')}.</Alert>}
        <Listing columns={['Person', 'Role', 'Owns>', 'Verified', '']} loading={loading} error={error} count={owners.length} empty={{ title: 'No one listed yet' }}>
          {owners.map((owner) => (
            <TableRow key={owner.id}>
              <TableCell className="font-medium">{fullName(owner)}</TableCell>
              <TableCell>{owner.kind === 'CONTROL' ? `Runs it${owner.title ? ` (${owner.title})` : ''}` : 'Owner'}</TableCell>
              <TableCell className="text-right tabular-nums">{owner.kind === 'OWNERSHIP' ? `${owner.ownership_bps / 100}%` : ''}</TableCell>
              <TableCell><StatusBadge status={owner.verified ? 'VERIFIED' : 'PENDING'} /></TableCell>
              <TableCell className="whitespace-nowrap text-right">
                {!owner.verified && <Button variant="ghost" size="sm" onClick={() => verify(owner)}>Mark verified</Button>}
                <Button variant="ghost" size="sm" onClick={() => setRemoving(owner)}>Remove</Button>
              </TableCell>
            </TableRow>
          ))}
        </Listing>
      </CardContent>
      {adding && (
        <FormModal
          title="Add person"
          submitLabel="Add person"
          onClose={() => setAdding(false)}
          onSubmit={(value) =>
            api.post(path, {
              kind,
              legal_first_name: value('first'),
              legal_last_name: value('last'),
              date_of_birth: value('dob'),
              ...(kind === 'OWNERSHIP' ? { ownership_bps: Math.round(Number(value('share')) * 100) } : { title: value('title') }),
            })
          }
        >
          <Select label="Role" value={kind} onChange={(e) => setKind(e.target.value)} options={[{ value: 'OWNERSHIP', label: 'Owns part of it' }, { value: 'CONTROL', label: 'Runs it' }]} />
          <div className="grid grid-cols-2 gap-4">
            <Input label="First name" name="first" maxLength={64} required />
            <Input label="Last name" name="last" maxLength={64} required />
            <Input label="Date of birth" name="dob" type="date" required />
            {kind === 'OWNERSHIP'
              ? <Input label="Share (%)" name="share" type="number" min="0.01" max="100" step="0.01" required />
              : <Input label="Job title" name="title" maxLength={64} />}
          </div>
        </FormModal>
      )}
      {removing && (
        <FormModal title={`Remove ${fullName(removing)}?`} submitLabel="Remove person" danger onClose={() => setRemoving(null)} onSubmit={() => api.delete(`${path}/${removing.id}`)}>
          <p className="text-sm text-slate-600">They are no longer listed as behind this business.</p>
        </FormModal>
      )}
    </Card>
  )
}
