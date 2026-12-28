import { useState } from 'react'
import { Input, Select } from '@/components/ui'
import { useDebounced, useQuery } from '@/hooks/useQuery'
import { withParams } from '@/api/client'
import { ACCOUNT_TYPES } from '@/lib/accounts'
import { formatAmount } from '@/lib/utils'
import type { Account, AccountType, Currency, Customer } from '@/types'

/** Find a customer by typing part of a name, then choose from the matches. */
export function CustomerPicker({ name = 'customer', onPick }: { name?: string; onPick?: (id: string) => void }) {
  const [search, setSearch] = useState('')
  const { data, loading, error } = useQuery<{ customers: Customer[] }>(
    withParams('/customers', { status: 'ACTIVE', limit: 50, q: useDebounced(search) })
  )
  const customers = data?.customers.filter((customer) => customer.type !== 'SYSTEM') ?? []
  const [picked, setPicked] = useState('')
  // A choice the search no longer shows is dropped, never swapped for another.
  const value = customers.some((customer) => customer.id === picked) ? picked : ''
  return (
    <>
      <Input label="Find customer" value={search} onChange={(e) => setSearch(e.target.value)} placeholder="Name, email or ID" />
      <Select
        label="Customer"
        name={name}
        required
        value={value}
        placeholder={loading ? 'Loading' : 'Choose a customer'}
        onChange={(e) => {
          setPicked(e.target.value)
          onPick?.(e.target.value)
        }}
        error={error ?? undefined}
        hint={data && customers.length === 0 ? 'No match. Add the customer on the Customers page first.' : undefined}
        options={customers.map((customer) => ({ value: customer.id, label: `${customer.name} (${customer.id})` }))}
      />
    </>
  )
}

/** Find an account by ID or owner, limited to the types and currency given. */
export function AccountPicker({ label, name, types, currency }: {
  label: string
  name: string
  types?: AccountType[]
  currency?: Currency
}) {
  const [search, setSearch] = useState('')
  const { data, loading, error } = useQuery<{ accounts: Account[] }>(
    withParams('/accounts', { status: 'ACTIVE', limit: 200, q: useDebounced(search) })
  )
  const accounts = (data?.accounts ?? []).filter(
    (account) => (!types || types.includes(account.type)) && (!currency || account.currency === currency)
  )
  return (
    <div className="grid grid-cols-3 gap-4">
      <Input label="Search" aria-label={`Search for: ${label}`} value={search} onChange={(e) => setSearch(e.target.value)} placeholder="Name or ID" />
      <div className="col-span-2">
        <Select
          // A narrower search or another currency starts the choice again
          key={`${currency}${accounts.map((account) => account.id).join()}`}
          label={label}
          name={name}
          required
          defaultValue={accounts.length === 1 ? accounts[0].id : ''}
          placeholder={loading ? 'Loading' : accounts.length ? 'Choose an account' : 'No matching account'}
          error={error ?? undefined}
          options={accounts.map((account) => ({
            value: account.id,
            label: `${account.owner_name}, ${ACCOUNT_TYPES[account.type]}: ${formatAmount(account.balances.available)} (${account.id})`,
          }))}
        />
      </div>
    </div>
  )
}
