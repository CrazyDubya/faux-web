import { useEffect, useState, useSyncExternalStore } from 'react'
import { api, store, withParams } from '@/api/client'

export function useSession() {
  return useSyncExternalStore(store.subscribe, store.get)
}

interface QueryResult<T> {
  data: T | null
  error: string | null
  loading: boolean
}

/**
 * Load a path and keep it current: it reloads after any change made through
 * the API. Pass null to load nothing.
 */
export function useQuery<T>(path: string | null): QueryResult<T> {
  const { version, token } = useSession()
  const [result, setResult] = useState<{ path: string; data: T | null; error: string | null }>()

  useEffect(() => {
    if (!path || !token) return
    let current = true
    api.get<T>(path).then(
      (data) => current && setResult({ path, data, error: null }),
      (error: Error) => current && setResult({ path, data: null, error: error.message })
    )
    return () => {
      current = false
    }
  }, [path, token, version])

  // While a reload is under way, the last answer for the same path stands.
  if (!path) return { data: null, error: null, loading: false }
  if (result?.path !== path) return { data: null, error: null, loading: true }
  return { data: result.data, error: result.error, loading: false }
}

/** Page through a cursor listing. Changing a filter returns to the first page. */
export function usePagedQuery<T extends { next_cursor?: string }>(
  path: string,
  filters: Record<string, string | undefined>
) {
  const base = withParams(path, filters)
  const [position, setPosition] = useState<{ base: string; cursors: string[] }>({ base, cursors: [] })
  const cursors = position.base === base ? position.cursors : []
  const query = useQuery<T>(withParams(path, { ...filters, cursor: cursors.at(-1) }))
  const next = query.data?.next_cursor

  return {
    ...query,
    page: cursors.length + 1,
    onNext: next ? () => setPosition({ base, cursors: [...cursors, next] }) : undefined,
    onPrevious: cursors.length ? () => setPosition({ base, cursors: cursors.slice(0, -1) }) : undefined,
  }
}

/** A value that settles once typing pauses, so a search is not sent per key. */
export function useDebounced(value: string, delay = 300): string {
  const [settled, setSettled] = useState(value)
  useEffect(() => {
    const timer = setTimeout(() => setSettled(value), delay)
    return () => clearTimeout(timer)
  }, [value, delay])
  return settled
}
