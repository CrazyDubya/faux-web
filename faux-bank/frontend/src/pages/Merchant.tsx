import { useState } from 'react'
import { Clock, CreditCard, Store } from 'lucide-react'
import { api } from '@/api/client'
import { PageHeader } from '@/components/layout/Header'
import {
  Alert, Button, Filters, FormModal, Input, Listing, Pager, SearchInput, Select, StatTile, StatusBadge, TableCell,
  TableRow, Tabs, TabsContent, TabsList, TabsTrigger,
} from '@/components/ui'
import { useDebounced, usePagedQuery, useQuery } from '@/hooks/useQuery'
import { formatAmount, formatCents, formatDate, humanize, toCents } from '@/lib/utils'
import type { Account, Authorization, Dispute, Page, Settlement, Summary } from '@/types'

const STATUSES = ['APPROVED', 'CAPTURED', 'VOIDED', 'EXPIRED']
const CATEGORIES = [
  { value: '', label: 'Not given' },
  { value: '5411', label: '5411 Grocery stores' },
  { value: '5812', label: '5812 Restaurants' },
  { value: '5311', label: '5311 Department stores' },
  { value: '5541', label: '5541 Service stations' },
  { value: '5732', label: '5732 Electronics' },
]
const REASONS = ['FRAUD', 'DUPLICATE', 'NOT_RECEIVED', 'NOT_AS_DESCRIBED', 'CANCELED']

type Action = 'capture' | 'void' | 'refund' | 'chargeback'

export function Merchant() {
  const [search, setSearch] = useState('')
  const [status, setStatus] = useState('')
  const [authorizing, setAuthorizing] = useState(false)
  const [action, setAction] = useState<{ kind: Action; authorization: Authorization } | null>(null)
  const { data: summary } = useQuery<Summary>('/operations/summary')
  const { data: merchants } = useQuery<Page & { accounts: Account[] }>('/accounts?type=MC&status=ACTIVE&limit=200')
  const { data, loading, error, page, onNext, onPrevious } = usePagedQuery<Page & { authorizations: Authorization[] }>(
    '/commercial/merchant/authorizations',
    { q: useDebounced(search), status }
  )
  const authorizations = data?.authorizations ?? []

  return (
    <div className="space-y-6 animate-fade-in">
      <PageHeader
        title="Merchant operations"
        subtitle="Card authorizations, captures and refunds"
        actions={
          <Button onClick={() => setAuthorizing(true)}>
            <CreditCard className="h-4 w-4" />
            New authorization
          </Button>
        }
      />

      <div className="grid gap-4 md:grid-cols-3">
        <StatTile label="Holds to capture" value={summary?.pending_authorizations} icon={Clock} tone="warning" />
        <StatTile label="All authorizations" value={data?.total?.toLocaleString()} note="Matching the filters below" icon={CreditCard} />
        <StatTile label="Active merchant accounts" value={merchants?.total} icon={Store} tone="success" />
      </div>

      <Tabs defaultValue="authorizations">
        <TabsList>
          <TabsTrigger value="authorizations">Authorizations</TabsTrigger>
          <TabsTrigger value="settlements">Settlements</TabsTrigger>
          <TabsTrigger value="chargebacks">Chargebacks</TabsTrigger>
        </TabsList>

        <TabsContent value="authorizations" className="space-y-4">
          <Filters>
            <SearchInput value={search} onChange={setSearch} placeholder="Search by authorization or merchant" />
            <Select aria-label="Status" value={status} onChange={(e) => setStatus(e.target.value)} options={[{ value: '', label: 'All statuses' }, ...STATUSES.map((value) => ({ value, label: humanize(value) }))]} />
          </Filters>
          <Listing
            columns={['Authorization', 'Merchant', 'Card account', 'Amount>', 'Captured>', 'Status', 'Expires', '']}
            loading={loading}
            error={error}
            count={authorizations.length}
            empty={{ title: 'No authorizations found', description: 'Authorize a card payment to place a hold.' }}
          >
            {authorizations.map((authorization) => (
              <TableRow key={authorization.id}>
                <TableCell>
                  <p className="font-mono text-xs">{authorization.id}</p>
                  {authorization.order_reference && <p className="text-xs text-slate-500">{authorization.order_reference}</p>}
                </TableCell>
                <TableCell>
                  <p className="font-medium">{authorization.merchant_name}</p>
                  {authorization.merchant_category_code && <p className="text-xs text-slate-500">Category {authorization.merchant_category_code}</p>}
                </TableCell>
                <TableCell className="font-mono text-xs text-slate-600">{authorization.customer_account_id}</TableCell>
                <TableCell className="text-right font-medium tabular-nums">{formatAmount(authorization.amount)}</TableCell>
                <TableCell className="text-right tabular-nums text-slate-600">{formatCents(authorization.amount_captured, authorization.amount.currency)}</TableCell>
                <TableCell><StatusBadge status={authorization.status} /></TableCell>
                <TableCell className="whitespace-nowrap text-slate-500">{formatDate(authorization.expires_at)}</TableCell>
                <TableCell className="whitespace-nowrap text-right">
                  {authorization.status === 'APPROVED' &&
                    (['capture', 'void'] as const).map((kind) => (
                      <Button key={kind} variant="ghost" size="sm" onClick={() => setAction({ kind, authorization })}>{humanize(kind)}</Button>
                    ))}
                  {authorization.transaction_id &&
                    (['refund', 'chargeback'] as const).map((kind) => (
                      <Button key={kind} variant="ghost" size="sm" onClick={() => setAction({ kind, authorization })}>{humanize(kind)}</Button>
                    ))}
                </TableCell>
              </TableRow>
            ))}
          </Listing>
          <Pager page={page} shown={authorizations.length} total={data?.total} noun="authorizations" onNext={onNext} onPrevious={onPrevious} />
        </TabsContent>
        <TabsContent value="settlements"><Settlements /></TabsContent>
        <TabsContent value="chargebacks"><Chargebacks /></TabsContent>
      </Tabs>

      {authorizing && <Authorize merchants={merchants?.accounts ?? []} onClose={() => setAuthorizing(false)} />}
      {action && <AuthorizationAction {...action} onClose={() => setAction(null)} />}
    </div>
  )
}

function Settlements() {
  const { data, loading, error } = useQuery<{ settlements: Settlement[] }>('/operations/settlements?limit=100')
  const settlements = data?.settlements ?? []
  return (
    <Listing
      columns={['Day', 'Merchant account', 'Sales>', 'Refunds>', 'Chargebacks>', 'Fees>', 'Net>']}
      loading={loading}
      error={error}
      count={settlements.length}
      empty={{ title: 'No settlements yet', description: "Each merchant's day settles when the end-of-day jobs run." }}
    >
      {settlements.map((settlement) => (
        <TableRow key={settlement.id}>
          <TableCell className="whitespace-nowrap">{formatDate(settlement.settlement_date)}</TableCell>
          <TableCell className="font-mono text-xs">{settlement.merchant_account_id}</TableCell>
          {[settlement.gross_sales, settlement.refunds, settlement.chargebacks, settlement.fees, settlement.net_amount].map((amount, index) => (
            <TableCell key={index} className="text-right tabular-nums">{formatAmount(amount)}</TableCell>
          ))}
        </TableRow>
      ))}
    </Listing>
  )
}

function Chargebacks() {
  const { data, loading, error } = useQuery<{ disputes: Dispute[] }>('/compliance/disputes')
  const chargebacks = data?.disputes.filter((dispute) => dispute.id.startsWith('CHB')) ?? []
  return (
    <Listing
      columns={['Chargeback', 'Customer', 'Reason', 'Payment>', 'Status', 'Respond by']}
      loading={loading}
      error={error}
      count={chargebacks.length}
      empty={{ title: 'No chargebacks', description: 'Raise one from a captured authorization. Decide them on the Compliance page.' }}
    >
      {chargebacks.map((chargeback) => (
        <TableRow key={chargeback.id}>
          <TableCell className="font-mono text-xs">{chargeback.id}</TableCell>
          <TableCell>{chargeback.customer_name}</TableCell>
          <TableCell>{humanize(chargeback.reason)}</TableCell>
          <TableCell className="text-right tabular-nums">{formatAmount(chargeback.amount)}</TableCell>
          <TableCell><StatusBadge status={chargeback.status} /></TableCell>
          <TableCell className="text-slate-500">{formatDate(chargeback.respond_by)}</TableCell>
        </TableRow>
      ))}
    </Listing>
  )
}

function Authorize({ merchants, onClose }: { merchants: Account[]; onClose: () => void }) {
  return (
    <FormModal
      title="New authorization"
      description="Places a hold on the card's account for seven days"
      submitLabel="Authorize"
      onClose={onClose}
      onSubmit={async (value) => {
        const merchant = merchants.find((account) => account.id === value('merchant'))
        if (!merchant) throw new Error('Open a merchant account first')
        const card = value('card') ?? ''
        await api.post('/commercial/merchant/authorize', {
          merchant_account: merchant.id,
          // An account ID stands in for a card in testing.
          card_token: /^[A-Z]{2}-[A-Z]{4}-[A-Z]{8}-[A-Z]{2}$/.test(card) ? `CARD-${card}` : card,
          amount: { value: toCents(value('amount') ?? ''), currency: merchant.currency },
          merchant_category_code: value('category'),
          order_reference: value('reference'),
        })
      }}
    >
      {merchants.length === 0 && <Alert variant="warning">There is no merchant account yet. Open one on the Accounts page.</Alert>}
      <Select label="Merchant account" name="merchant" options={merchants.map((account) => ({ value: account.id, label: `${account.owner_name} (${account.id})` }))} />
      <Input label="Card token or retail account ID" name="card" className="font-mono" required />
      <div className="grid grid-cols-2 gap-4">
        <Input label="Amount" name="amount" type="number" min="0.01" step="0.01" required />
        <Select label="Merchant category" name="category" options={CATEGORIES} />
      </div>
      <Input label="Order reference" name="reference" />
    </FormModal>
  )
}

function AuthorizationAction({ kind, authorization, onClose }: { kind: Action; authorization: Authorization; onClose: () => void }) {
  const { currency } = authorization.amount
  const left = authorization.amount.value - authorization.amount_captured
  const amount = (value?: string) => (value ? { value: toCents(value), currency } : undefined)
  const path = '/commercial/merchant'
  const amountInput = (hint: string) => (
    <Input label={`Amount (${currency})`} name="amount" type="number" min="0.01" step="0.01" hint={hint} />
  )

  switch (kind) {
    case 'capture':
      return (
        <FormModal title="Capture" description={authorization.id} submitLabel="Capture" onClose={onClose}
          onSubmit={(value) => api.post(`${path}/capture`, { authorization_id: authorization.id, amount: amount(value('amount')) })}>
          {amountInput(`Leave blank for all of the remaining ${formatCents(left, currency)}`)}
        </FormModal>
      )
    case 'void':
      return (
        <FormModal title="Void this authorization?" submitLabel="Void authorization" danger onClose={onClose}
          onSubmit={() => api.post(`${path}/void`, { authorization_id: authorization.id })}>
          <p className="text-sm text-slate-600">{formatCents(left, currency)} goes back to the customer's available balance.</p>
        </FormModal>
      )
    case 'refund':
      return (
        <FormModal title="Refund" description={`Payment ${authorization.transaction_id}`} submitLabel="Refund" onClose={onClose}
          onSubmit={(value) =>
            api.post(`${path}/refund`, {
              original_transaction_id: authorization.transaction_id,
              amount: amount(value('amount')),
              reason: value('reason'),
            })
          }>
          {amountInput('Leave blank for everything not yet refunded')}
          <Input label="Reason" name="reason" />
        </FormModal>
      )
    case 'chargeback':
      return (
        <FormModal title="Raise a chargeback" description="Takes the money back from the merchant and opens a dispute" submitLabel="Raise chargeback" danger onClose={onClose}
          onSubmit={(value) =>
            api.post(`${path}/chargeback`, {
              transaction_id: authorization.transaction_id,
              reason_code: value('reason'),
              amount: amount(value('amount')),
            })
          }>
          <Select label="Reason" name="reason" options={REASONS.map((value) => ({ value, label: humanize(value) }))} />
          {amountInput('Leave blank for the whole payment')}
        </FormModal>
      )
  }
}
