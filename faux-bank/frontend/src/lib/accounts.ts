import type { AccountSegment, AccountType } from '@/types'

export const ACCOUNT_TYPES: Record<AccountType, string> = {
  CH: 'Checking',
  SV: 'Savings',
  MM: 'Money Market',
  CD: 'Certificate of Deposit',
  LN: 'Loan',
  MG: 'Mortgage',
  CC: 'Credit Card',
  LC: 'Line of Credit',
  MC: 'Merchant',
  TR: 'Trust',
  ES: 'Escrow',
  OP: 'Operating',
}

const SEGMENTS: Record<AccountSegment, string> = {
  RETL: 'Retail',
  COMM: 'Commercial',
  GOVT: 'Government',
}

/** Account types that can be opened directly, and the segments each allows. */
export const OPENABLE: Partial<Record<AccountType, AccountSegment[]>> = {
  CH: ['RETL', 'COMM', 'GOVT'],
  SV: ['RETL', 'COMM'],
  MM: ['RETL', 'COMM'],
  CD: ['RETL', 'COMM'],
  CC: ['RETL', 'COMM'],
  MC: ['COMM'],
  TR: ['RETL'],
}

export const typeOptions = (types: string[]) =>
  types.map((value) => ({ value, label: ACCOUNT_TYPES[value as AccountType] }))
export const segmentOptions = (segments: AccountSegment[]) =>
  segments.map((value) => ({ value, label: SEGMENTS[value] }))

export const CURRENCY_OPTIONS = [
  { value: 'FXUSD', label: 'F$ FauxDollar' },
  { value: 'FXEUR', label: 'F€ FauxEuro' },
  { value: 'FXGBP', label: 'F£ FauxPound' },
]
