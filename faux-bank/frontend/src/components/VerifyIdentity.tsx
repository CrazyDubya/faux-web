import { api } from '@/api/client'
import { FormModal, Input, Select } from '@/components/ui'
import type { Customer } from '@/types'

/** Record the outcome of an identity check. */
export function VerifyIdentity({ customer, onClose }: { customer: Customer; onClose: () => void }) {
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
