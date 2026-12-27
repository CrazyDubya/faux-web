import { clsx, type ClassValue } from 'clsx'
import { twMerge } from 'tailwind-merge'
import type { Amount, Currency } from '@/types'

export function cn(...inputs: ClassValue[]) {
  return twMerge(clsx(inputs))
}

const SYMBOLS: Record<Currency, string> = { FXUSD: 'F$', FXEUR: 'F€', FXGBP: 'F£' }

export function formatCents(cents: number, currency: Currency = 'FXUSD'): string {
  const digits = (Math.abs(cents) / 100).toLocaleString('en-US', {
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  })
  return `${cents < 0 ? '-' : ''}${SYMBOLS[currency]}${digits}`
}

export function formatAmount(amount: Amount): string {
  return formatCents(amount.value, amount.currency)
}

/** The bank keeps its days in UTC, so times are shown in UTC too. */
export function formatDate(date: string): string {
  return new Date(date).toLocaleDateString('en-US', {
    year: 'numeric',
    month: 'short',
    day: 'numeric',
    timeZone: 'UTC',
  })
}

export function formatDateTime(date: string): string {
  return new Date(date).toLocaleString('en-US', {
    year: 'numeric',
    month: 'short',
    day: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
    timeZone: 'UTC',
  })
}

const ACRONYMS = /\b(ach|fx|ctr|sar|id)\b/gi

/** ACH_CREDIT becomes "ACH credit", UNDER_REVIEW "Under review". */
export function humanize(code: string): string {
  const words = code.replace(/_/g, ' ').toLowerCase()
  const sentence = words.charAt(0).toUpperCase() + words.slice(1)
  return sentence.replace(ACRONYMS, (word) => word.toUpperCase())
}

/** Read a money field as whole cents. */
export function toCents(value: string): number {
  const cents = Math.round(Number(value) * 100)
  if (!Number.isFinite(cents) || cents <= 0) throw new Error('Enter an amount greater than zero')
  return cents
}

/** Download rows as a CSV file. */
export function downloadCsv(filename: string, rows: (string | number)[][]) {
  const cell = (value: string | number) => {
    // A leading =, +, - or @ in text would run as a formula in a spreadsheet.
    const text = typeof value === 'string' && /^[=+\-@\t\r]/.test(value) ? `'${value}` : String(value)
    return `"${text.replace(/"/g, '""')}"`
  }
  const csv = rows.map((row) => row.map(cell).join(',')).join('\r\n')
  const url = URL.createObjectURL(new Blob([csv], { type: 'text/csv' }))
  const link = document.createElement('a')
  link.href = url
  link.download = filename
  link.click()
  URL.revokeObjectURL(url)
}
