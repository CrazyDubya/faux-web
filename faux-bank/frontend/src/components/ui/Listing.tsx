import type { ReactNode } from 'react'
import { ChevronLeft, ChevronRight, Search } from 'lucide-react'
import { Alert } from './Alert'
import { Button } from './Button'
import { Card, CardContent } from './Card'
import { EmptyState } from './EmptyState'
import { Input } from './Input'
import { PageLoader } from './Spinner'
import { Table, TableBody, TableHead, TableHeader, TableRow } from './Table'

interface ListingProps {
  /** Column titles; end one with ">" to right-align it. */
  columns: string[]
  loading: boolean
  error: string | null
  count: number
  empty: { title: string; description?: string; action?: ReactNode }
  children: ReactNode
}

/** A table that also covers loading, failing and having nothing to show. */
export function Listing({ columns, loading, error, count, empty, children }: ListingProps) {
  if (error) return <Alert variant="error" title="Could not load this">{error}</Alert>
  if (loading) return <PageLoader />
  if (count === 0) {
    return (
      <Card>
        <EmptyState {...empty} />
      </Card>
    )
  }
  return (
    <Table>
      <TableHeader>
        <TableRow>
          {columns.map((column) => (
            <TableHead key={column} className={column.endsWith('>') ? 'text-right' : ''}>
              {column.replace('>', '')}
            </TableHead>
          ))}
        </TableRow>
      </TableHeader>
      <TableBody>{children}</TableBody>
    </Table>
  )
}

interface PagerProps {
  page: number
  shown: number
  total?: number
  noun: string
  onNext?: () => void
  onPrevious?: () => void
}

export function Pager({ page, shown, total, noun, onNext, onPrevious }: PagerProps) {
  if (shown === 0) return null
  return (
    <div className="flex items-center justify-between">
      <p className="text-sm text-slate-500">
        {total === undefined ? `Page ${page}` : `Showing ${shown} of ${total.toLocaleString()} ${noun}, page ${page}`}
      </p>
      <div className="flex gap-2">
        <Button variant="outline" size="sm" disabled={!onPrevious} onClick={onPrevious}>
          <ChevronLeft className="h-4 w-4" />
          Previous
        </Button>
        <Button variant="outline" size="sm" disabled={!onNext} onClick={onNext}>
          Next
          <ChevronRight className="h-4 w-4" />
        </Button>
      </div>
    </div>
  )
}

/** The bar of filters above a listing. */
export function Filters({ children }: { children: ReactNode }) {
  return (
    <Card>
      <CardContent className="flex flex-wrap gap-4 p-4">{children}</CardContent>
    </Card>
  )
}

export function SearchInput({ value, onChange, placeholder }: {
  value: string
  onChange: (value: string) => void
  placeholder: string
}) {
  return (
    <div className="relative min-w-48 flex-1">
      <Search className="absolute left-3 top-3 h-4 w-4 text-slate-400" />
      <Input
        type="search"
        aria-label={placeholder}
        placeholder={placeholder}
        value={value}
        onChange={(event) => onChange(event.target.value)}
        className="pl-10"
      />
    </div>
  )
}
