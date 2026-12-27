import { Clock, LogOut, User } from 'lucide-react'
import { signOut } from '@/api/client'
import { Button } from '@/components/ui/Button'
import { useQuery } from '@/hooks/useQuery'
import { AGENT_TYPES } from '@/lib/capabilities'
import { formatDateTime } from '@/lib/utils'
import type { Agent, SimulatedTime } from '@/types'

interface HeaderProps {
  title: string
  subtitle?: string
}

export function Header({ title, subtitle }: HeaderProps) {
  const { data: agent } = useQuery<Agent>('/agents/me')
  const { data: time } = useQuery<SimulatedTime>('/testing/time')
  const shifted = Boolean(time?.time_offset_seconds)

  return (
    <header className="sticky top-0 z-30 flex h-16 items-center justify-between border-b border-slate-200 bg-white/80 px-6 backdrop-blur-xl">
      <div>
        <p className="text-xl font-semibold text-slate-900">{title}</p>
        {subtitle && <p className="hidden text-sm text-slate-500 sm:block">{subtitle}</p>}
      </div>

      <div className="flex items-center gap-4">
        {time && (
          <div
            className={`hidden items-center gap-2 rounded-lg px-3 py-1.5 text-sm font-medium md:flex ${
              shifted ? 'bg-warning-50 text-warning-600' : 'bg-purple-50 text-purple-700'
            }`}
            title={shifted ? 'The simulation clock has been moved forward' : 'The simulation runs in real time'}
          >
            <Clock className="h-4 w-4" />
            {formatDateTime(time.current_time)} UTC
          </div>
        )}
        <div className="flex items-center gap-3 border-l border-slate-200 pl-4">
          <div className="hidden text-right sm:block">
            <p className="text-sm font-medium text-slate-900">{agent?.id ?? '–'}</p>
            <p className="text-xs text-slate-500">{agent && AGENT_TYPES[agent.type]}</p>
          </div>
          <div className="rounded-full bg-purple-100 p-2.5">
            <User className="h-5 w-5 text-purple-600" />
          </div>
          <Button variant="ghost" size="icon" title="Disconnect" aria-label="Disconnect" onClick={() => signOut()}>
            <LogOut className="h-5 w-5" />
          </Button>
        </div>
      </div>
    </header>
  )
}

interface PageHeaderProps {
  title: string
  subtitle?: string
  actions?: React.ReactNode
}

export function PageHeader({ title, subtitle, actions }: PageHeaderProps) {
  return (
    <div className="mb-6">
      <div className="flex flex-wrap items-start justify-between gap-4">
        <div>
          <h1 className="text-2xl font-bold text-slate-900">{title}</h1>
          {subtitle && <p className="mt-1 text-slate-500">{subtitle}</p>}
        </div>
        {actions && <div className="flex items-center gap-2">{actions}</div>}
      </div>
    </div>
  )
}
