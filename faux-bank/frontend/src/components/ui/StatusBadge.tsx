import { humanize } from '@/lib/utils'
import { Badge, type BadgeProps } from './Badge'

const VARIANTS: Record<string, BadgeProps['variant']> = {
  ACTIVE: 'success',
  POSTED: 'success',
  CAPTURED: 'success',
  APPROVED: 'success',
  VERIFIED: 'success',
  COMPLETED: 'success',
  RESOLVED_CUSTOMER: 'success',
  LOW: 'success',
  SETTLED: 'success',
  PAID: 'success',
  PAID_OFF: 'success',
  FILED: 'success',
  CLEAR: 'success',
  FALSE_POSITIVE: 'success',
  ISSUED: 'warning',
  SUBMITTED: 'warning',
  SCREENING: 'warning',
  DELINQUENT: 'warning',
  PENDING_REVIEW: 'warning',
  POTENTIAL_MATCH: 'warning',
  DEFAULT: 'error',
  CHARGED_OFF: 'error',
  RETURNED: 'error',
  CONFIRMED_MATCH: 'error',
  PENDING: 'warning',
  FROZEN: 'warning',
  SUSPENDED: 'warning',
  HELD: 'warning',
  UNDER_REVIEW: 'warning',
  EVIDENCE_NEEDED: 'warning',
  MORE_INFO_NEEDED: 'warning',
  NOT_STARTED: 'warning',
  HIGH: 'warning',
  OPEN: 'error',
  ESCALATED: 'error',
  FAILED: 'error',
  REJECTED: 'error',
  REVOKED: 'error',
  DECLINED: 'error',
  PROHIBITED: 'error',
}

export function StatusBadge({ status }: { status: string }) {
  return <Badge variant={VARIANTS[status] ?? 'default'}>{humanize(status)}</Badge>
}
