import type { ElementType } from 'react'
import { Link } from 'react-router-dom'
import { Card, CardContent } from './Card'

const TONES = {
  purple: 'bg-purple-100 text-purple-600',
  success: 'bg-success-50 text-success-600',
  warning: 'bg-warning-50 text-warning-600',
  error: 'bg-error-50 text-error-600',
}

export function StatTile({ label, value, note, icon: Icon, tone = 'purple', href }: {
  label: string
  /** Leave undefined while loading. */
  value?: string | number
  note?: string
  icon: ElementType
  tone?: keyof typeof TONES
  href?: string
}) {
  const tile = (
    <Card className={href ? 'card-interactive h-full' : 'h-full'}>
      <CardContent className="flex items-start justify-between gap-3 p-5">
        <div>
          <p className="text-sm text-slate-500">{label}</p>
          <p className="mt-1 text-2xl font-bold tabular-nums text-slate-900">{value ?? '–'}</p>
          {note && <p className="mt-1 text-xs text-slate-500">{note}</p>}
        </div>
        <div className={`rounded-lg p-2 ${TONES[tone]}`}>
          <Icon className="h-5 w-5" />
        </div>
      </CardContent>
    </Card>
  )
  return href ? <Link to={href}>{tile}</Link> : tile
}
