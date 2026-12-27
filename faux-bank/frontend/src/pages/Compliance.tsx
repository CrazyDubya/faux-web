import { useState } from 'react'
import { FilePlus, FileWarning } from 'lucide-react'
import { api } from '@/api/client'
import { PageHeader } from '@/components/layout/Header'
import {
  Button, Facts, Filters, FormModal, Input, Listing, Select, StatusBadge, TableCell, TableRow, Tabs, TabsContent,
  TabsList, TabsTrigger,
} from '@/components/ui'
import { useQuery } from '@/hooks/useQuery'
import { withParams } from '@/api/client'
import { formatAmount, formatDate, formatDateTime, humanize } from '@/lib/utils'
import type { Dispute, KycVerification, Summary } from '@/types'

const options = (values: string[]) => values.map((value) => ({ value, label: humanize(value) }))
const KYC_STATUSES = ['PENDING', 'APPROVED', 'REJECTED', 'EXPIRED']
const KYC_TYPES = ['IDENTITY', 'ADDRESS', 'INCOME', 'BUSINESS']
const DISPUTE_STATUSES = ['OPEN', 'UNDER_REVIEW', 'RESOLVED_CUSTOMER', 'RESOLVED_MERCHANT']
const DISPUTE_REASONS = ['UNAUTHORIZED', 'DUPLICATE', 'WRONG_AMOUNT', 'NOT_RECEIVED', 'NOT_AS_DESCRIBED', 'FRAUD', 'CANCELED']

const Count = ({ value }: { value?: number }) =>
  value ? <span className="ml-2 rounded-full bg-warning-600 px-2 py-0.5 text-xs text-white">{value}</span> : null

export function Compliance() {
  const { data: summary } = useQuery<Summary>('/operations/summary')
  return (
    <div className="space-y-6 animate-fade-in">
      <PageHeader title="Compliance" subtitle="Document reviews and payment disputes" />
      <Tabs defaultValue="kyc">
        <TabsList>
          <TabsTrigger value="kyc">KYC reviews<Count value={summary?.pending_kyc} /></TabsTrigger>
          <TabsTrigger value="disputes">Disputes<Count value={summary?.open_disputes} /></TabsTrigger>
        </TabsList>
        <TabsContent value="kyc"><KycReviews /></TabsContent>
        <TabsContent value="disputes"><Disputes /></TabsContent>
      </Tabs>
    </div>
  )
}

function KycReviews() {
  const [status, setStatus] = useState('')
  const [submitting, setSubmitting] = useState(false)
  const [reviewing, setReviewing] = useState<KycVerification | null>(null)
  const { data, loading, error } = useQuery<{ verifications: KycVerification[] }>(withParams('/compliance/kyc', { status }))
  const verifications = data?.verifications ?? []

  return (
    <div className="space-y-4">
      <Filters>
        <Select aria-label="Status" value={status} onChange={(e) => setStatus(e.target.value)} options={[{ value: '', label: 'All statuses' }, ...options(KYC_STATUSES)]} />
        <Button variant="outline" className="ml-auto" onClick={() => setSubmitting(true)}>
          <FilePlus className="h-4 w-4" />
          Submit documents
        </Button>
      </Filters>
      <Listing
        columns={['Verification', 'Customer', 'Checks', 'Documents>', 'Status', 'Submitted', '']}
        loading={loading}
        error={error}
        count={verifications.length}
        empty={{ title: 'Nothing to review', description: 'Submitted documents appear here.' }}
      >
        {verifications.map((verification) => (
          <TableRow key={verification.id}>
            <TableCell className="font-mono text-xs">{verification.id}</TableCell>
            <TableCell>{verification.customer_name}</TableCell>
            <TableCell>{humanize(verification.verification_type)}</TableCell>
            <TableCell className="text-right">{verification.documents?.length ?? 0}</TableCell>
            <TableCell><StatusBadge status={verification.status} /></TableCell>
            <TableCell className="whitespace-nowrap text-slate-500">{formatDateTime(verification.created_at)}</TableCell>
            <TableCell className="text-right">
              {verification.status === 'PENDING' ? (
                <Button variant="ghost" size="sm" onClick={() => setReviewing(verification)}>Review</Button>
              ) : (
                <span className="text-xs text-slate-500">{verification.review_notes}</span>
              )}
            </TableCell>
          </TableRow>
        ))}
      </Listing>

      {submitting && (
        <FormModal
          title="Submit documents"
          description="The simulation approves most submissions by itself about a second later"
          submitLabel="Submit"
          onClose={() => setSubmitting(false)}
          onSubmit={(value) => {
            const documents = (value('documents') ?? '').split(',').map((name) => name.trim()).filter(Boolean)
            return api.post('/compliance/kyc/verify', {
              customer_id: value('customer'),
              verification_type: value('type'),
              documents: documents.map((reference) => ({ type: 'DOCUMENT', reference })),
            })
          }}
        >
          <Input label="Customer ID" name="customer" className="font-mono" required />
          <Select label="What it checks" name="type" options={options(KYC_TYPES)} />
          <Input label="Document references" name="documents" hint="Separate several with commas" />
        </FormModal>
      )}
      {reviewing && (
        <FormModal
          title="Review documents"
          submitLabel="Save decision"
          onClose={() => setReviewing(null)}
          onSubmit={(value) =>
            api.post(`/compliance/kyc/${reviewing.id}/review`, {
              approved: value('decision') === 'approve',
              notes: value('notes'),
            })
          }
        >
          <Facts
            items={[
              ['Customer', reviewing.customer_name],
              ['Checks', humanize(reviewing.verification_type)],
              ['Documents', reviewing.documents?.map((document) => document.reference).join(', ') || 'None attached'],
            ]}
          />
          <Select label="Decision" name="decision" options={[{ value: 'approve', label: 'Approve' }, { value: 'reject', label: 'Reject' }]} />
          <Input label="Notes" name="notes" maxLength={512} />
        </FormModal>
      )}
    </div>
  )
}

function Disputes() {
  const [status, setStatus] = useState('')
  const [opening, setOpening] = useState(false)
  const [selected, setSelected] = useState<{ dispute: Dispute; mode: 'resolve' | 'evidence' } | null>(null)
  const { data, loading, error } = useQuery<{ disputes: Dispute[] }>(withParams('/compliance/disputes', { status }))
  const disputes = data?.disputes ?? []

  return (
    <div className="space-y-4">
      <Filters>
        <Select aria-label="Status" value={status} onChange={(e) => setStatus(e.target.value)} options={[{ value: '', label: 'All statuses' }, ...options(DISPUTE_STATUSES)]} />
        <Button variant="outline" className="ml-auto" onClick={() => setOpening(true)}>
          <FileWarning className="h-4 w-4" />
          Open dispute
        </Button>
      </Filters>
      <Listing
        columns={['Dispute', 'Customer', 'Reason', 'Payment>', 'Provisional credit>', 'Status', 'Respond by', '']}
        loading={loading}
        error={error}
        count={disputes.length}
        empty={{ title: 'No disputes', description: 'Open one from the ID of the payment in question.' }}
      >
        {disputes.map((dispute) => (
          <TableRow key={dispute.id}>
            <TableCell>
              <p className="font-mono text-xs">{dispute.id}</p>
              {dispute.description && <p className="max-w-48 truncate text-xs text-slate-500" title={dispute.description}>{dispute.description}</p>}
            </TableCell>
            <TableCell>{dispute.customer_name}</TableCell>
            <TableCell>{humanize(dispute.reason)}</TableCell>
            <TableCell className="text-right tabular-nums">{formatAmount(dispute.amount)}</TableCell>
            <TableCell className="text-right tabular-nums">{dispute.provisional_credit_amount ? formatAmount(dispute.provisional_credit_amount) : 'None'}</TableCell>
            <TableCell><StatusBadge status={dispute.status} /></TableCell>
            <TableCell className="whitespace-nowrap text-slate-500">{formatDate(dispute.respond_by)}</TableCell>
            <TableCell className="whitespace-nowrap text-right">
              {dispute.status.startsWith('RESOLVED') ? (
                <span className="text-xs text-slate-500">{dispute.resolution}</span>
              ) : (
                <>
                  {dispute.status === 'OPEN' && (
                    <Button variant="ghost" size="sm" onClick={() => setSelected({ dispute, mode: 'evidence' })}>Add evidence</Button>
                  )}
                  <Button variant="ghost" size="sm" onClick={() => setSelected({ dispute, mode: 'resolve' })}>Decide</Button>
                </>
              )}
            </TableCell>
          </TableRow>
        ))}
      </Listing>

      {opening && (
        <FormModal
          title="Open dispute"
          description="Payments up to F$500 are credited back while the dispute is open"
          submitLabel="Open dispute"
          onClose={() => setOpening(false)}
          onSubmit={(value) =>
            api.post('/compliance/disputes', {
              transaction_id: value('transaction'),
              reason: value('reason'),
              description: value('description'),
            })
          }
        >
          <Input label="Transaction ID" name="transaction" className="font-mono" required />
          <Select label="Reason" name="reason" options={options(DISPUTE_REASONS)} />
          <Input label="What happened" name="description" maxLength={2000} />
        </FormModal>
      )}
      {selected?.mode === 'evidence' && (
        <FormModal
          title="Add evidence"
          description={selected.dispute.id}
          submitLabel="Add evidence"
          onClose={() => setSelected(null)}
          onSubmit={(value) =>
            api.post(`/compliance/disputes/${selected.dispute.id}/evidence`, {
              evidence_type: value('type'),
              description: value('description'),
            })
          }
        >
          <Input label="Kind of evidence" name="type" placeholder="Receipt" required />
          <Input label="What it shows" name="description" required />
        </FormModal>
      )}
      {selected?.mode === 'resolve' && (
        <FormModal
          title="Decide dispute"
          submitLabel="Save decision"
          onClose={() => setSelected(null)}
          onSubmit={(value) =>
            api.post(`/compliance/disputes/${selected.dispute.id}/resolve`, {
              resolution: value('resolution'),
              notes: value('notes'),
            })
          }
        >
          <Facts
            items={[
              ['Customer', selected.dispute.customer_name],
              ['Payment', formatAmount(selected.dispute.amount)],
              ['Transaction', <span className="font-mono text-xs">{selected.dispute.transaction_id}</span>],
              ['Reason', humanize(selected.dispute.reason)],
              ...(selected.dispute.metadata?.evidence ?? []).map(
                (evidence, index): [string, string] => [`Evidence ${index + 1}`, `${evidence.evidence_type}: ${evidence.description}`]
              ),
            ]}
          />
          <Select
            label="Decide for"
            name="resolution"
            options={[{ value: 'CUSTOMER', label: 'Customer' }, { value: 'MERCHANT', label: 'Merchant' }]}
            hint={selected.dispute.provisional_credit_amount ? 'Deciding for the merchant takes the provisional credit back' : undefined}
          />
          <Input label="Notes" name="notes" maxLength={512} />
        </FormModal>
      )}
    </div>
  )
}
