import { useEffect, useState, type FormEvent } from 'react'
import { KeyRound, Landmark, UserPlus } from 'lucide-react'
import { api, signIn } from '@/api/client'
import { Alert } from '@/components/ui/Alert'
import { Button } from '@/components/ui/Button'
import { Card, CardContent } from '@/components/ui/Card'
import { Input } from '@/components/ui/Input'
import { useSession } from '@/hooks/useQuery'
import { ALL_CAPABILITIES } from '@/lib/capabilities'
import type { Agent, AgentCredentials } from '@/types'

/** Shown until the console holds a working agent token. */
export function Connect() {
  const { notice } = useSession()
  const [token, setToken] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const [created, setCreated] = useState('')
  const [environment, setEnvironment] = useState('')

  useEffect(() => {
    fetch('/health')
      .then((response) => response.json())
      .then((health: { environment?: string }) => setEnvironment(health.environment ?? ''))
      .catch(() => setError('The bank API cannot be reached. Start it with "npm run dev" in faux-bank.'))
  }, [])

  const attempt = async (work: () => Promise<void>) => {
    setBusy(true)
    setError('')
    try {
      await work()
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : 'Something went wrong')
    }
    setBusy(false)
  }

  const connect = (event: FormEvent) => {
    event.preventDefault()
    void attempt(async () => {
      await api.get<Agent>('/agents/me', token.trim())
      signIn(token.trim())
    })
  }

  const createAdmin = () =>
    attempt(async () => {
      const credentials = await api.post<AgentCredentials>('/agents/register', {
        agent_id: `console-${Date.now().toString(36)}`,
        agent_type: 'ADMIN',
        capabilities_requested: ALL_CAPABILITIES,
        rate_limits: { requests_per_minute: 1000 },
      })
      setCreated(credentials.token)
    })

  return (
    <main className="flex min-h-screen items-center justify-center bg-slate-50 p-4">
      <Card className="w-full max-w-md">
        <CardContent className="space-y-5 p-8">
          <div className="flex items-center gap-3">
            <div className="gradient-purple flex h-10 w-10 items-center justify-center rounded-lg">
              <Landmark className="h-5 w-5 text-white" />
            </div>
            <div>
              <h1 className="text-xl font-bold text-slate-900">FauxBank</h1>
              <p className="text-sm text-slate-500">Connect with an agent token</p>
            </div>
          </div>

          {notice && !error && <Alert variant="warning">{notice}</Alert>}
          {error && <Alert variant="error">{error}</Alert>}

          {created ? (
            <div className="space-y-4">
              <Alert variant="warning" title="Save this token">
                It is shown once. You need it to connect from another browser.
              </Alert>
              <Input label="Admin token" value={created} readOnly className="font-mono" onFocus={(e) => e.target.select()} />
              <Button className="w-full" onClick={() => signIn(created)}>
                Open the console
              </Button>
            </div>
          ) : (
            <form onSubmit={connect} className="space-y-4">
              <Input
                label="Agent token"
                type="password"
                autoComplete="off"
                value={token}
                onChange={(event) => setToken(event.target.value)}
                required
              />
              <Button type="submit" className="w-full" loading={busy}>
                <KeyRound className="h-4 w-4" />
                Connect
              </Button>
              {environment === 'development' && (
                <div className="space-y-3 border-t border-slate-200 pt-4">
                  <p className="text-sm text-slate-500">
                    No token yet? A development bank lets you create an admin agent.
                  </p>
                  <Button variant="outline" className="w-full" onClick={createAdmin} disabled={busy}>
                    <UserPlus className="h-4 w-4" />
                    Create an admin agent
                  </Button>
                </div>
              )}
            </form>
          )}
        </CardContent>
      </Card>
    </main>
  )
}
