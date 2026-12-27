const TOKEN_KEY = 'fauxbank_token'

export class ApiError extends Error {
  code: string
  status: number

  constructor(message: string, code: string, status: number) {
    super(message)
    this.name = 'ApiError'
    this.code = code
    this.status = status
  }
}

function readToken(): string | null {
  try {
    return localStorage.getItem(TOKEN_KEY)
  } catch {
    return null
  }
}

/**
 * Connection state shared by every component: who is signed in, and a version
 * that moves whenever data may have changed so that open queries reload.
 */
let state = { token: readToken(), version: 0, notice: '' }
const listeners = new Set<() => void>()

function setState(next: Partial<typeof state>) {
  state = { ...state, ...next }
  listeners.forEach((listener) => listener())
}

export const store = {
  subscribe(listener: () => void) {
    listeners.add(listener)
    return () => void listeners.delete(listener)
  },
  get: () => state,
}

/** Reload everything on screen. */
export function refresh() {
  setState({ version: state.version + 1 })
}

export function signIn(token: string) {
  try {
    localStorage.setItem(TOKEN_KEY, token)
  } catch {
    // Without storage the session simply lasts until the page is closed.
  }
  setState({ token, version: state.version + 1, notice: '' })
}

export function signOut(notice = '') {
  try {
    localStorage.removeItem(TOKEN_KEY)
  } catch {
    // Nothing was stored.
  }
  setState({ token: null, notice })
}

/** Build an error message from the API's formats, naming the field at fault. */
function describe(body: unknown, fallback: string): { message: string; code: string } {
  const { message, code, details, error } = (body ?? {}) as {
    message?: string
    code?: string
    details?: Record<string, unknown>
    error?: { issues?: { path: (string | number)[]; message: string }[] }
  }
  if (error?.issues) {
    const issues = error.issues.map((issue) =>
      issue.path.length ? `${issue.path.join('.')}: ${issue.message}` : issue.message
    )
    return { message: issues.join('. '), code: 'FB-0000' }
  }
  const specifics = Object.values(details?.validation_errors ?? {}).flat()
  return {
    message: specifics.length ? specifics.join('. ') : (message ?? fallback),
    code: code ?? 'FB-0000',
  }
}

async function request<T>(method: string, path: string, body?: unknown, token = state.token): Promise<T> {
  let response: Response
  try {
    response = await fetch(`/v1${path}`, {
      method,
      headers: {
        'Content-Type': 'application/json',
        ...(token ? { Authorization: `Bearer ${token}` } : {}),
      },
      body: body === undefined ? undefined : JSON.stringify(body),
    })
  } catch {
    throw new ApiError('The bank API cannot be reached. Is it running?', 'FB-0000', 0)
  }

  const json: unknown = await response.json().catch(() => null)
  if (!response.ok) {
    const { message, code } = describe(json, response.statusText || `Request failed (${response.status})`)
    // Only the session's own token expiring ends the session.
    if (response.status === 401 && token && token === state.token) {
      signOut('Your token is no longer valid. Connect again to continue.')
    }
    throw new ApiError(message, code, response.status)
  }
  if (method !== 'GET') refresh()
  return json as T
}

export const api = {
  get: <T>(path: string, token?: string) => request<T>('GET', path, undefined, token),
  post: <T>(path: string, body?: unknown) => request<T>('POST', path, body ?? {}),
  put: <T>(path: string, body: unknown) => request<T>('PUT', path, body),
  patch: <T>(path: string, body: unknown) => request<T>('PATCH', path, body),
  delete: <T>(path: string) => request<T>('DELETE', path),
}

/** Add query parameters to a path, leaving out empty ones. */
export function withParams(path: string, params: Record<string, string | number | undefined>): string {
  const query = new URLSearchParams()
  for (const [key, value] of Object.entries(params)) {
    if (value !== undefined && value !== '') query.set(key, String(value))
  }
  return query.size ? `${path}?${query}` : path
}
