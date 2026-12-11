import type {
  MultibaseCreateInput,
  MultibaseHealth,
  MultibaseKeys,
  MultibaseProject,
} from './types'

/**
 * multibase: Studio runs in multi-project mode when CONTROLPLANE_URL is set. Without it every
 * patched code path falls back to the upstream single-project behaviour.
 */
export const isMultibase = () => !!process.env.CONTROLPLANE_URL

export class ControlPlaneError extends Error {
  constructor(
    message: string,
    public status: number,
    public code?: string
  ) {
    super(message)
    this.name = 'ControlPlaneError'
  }
}

async function cp<T>(path: string, init: { method?: string; body?: unknown } = {}): Promise<T> {
  const base = process.env.CONTROLPLANE_URL
  if (!base) throw new ControlPlaneError('CONTROLPLANE_URL is not set', 500)

  let response: Response
  try {
    response = await fetch(`${base.replace(/\/$/, '')}/api${path}`, {
      method: init.method ?? 'GET',
      headers: {
        Authorization: `Bearer ${process.env.CONTROLPLANE_TOKEN ?? ''}`,
        ...(init.body !== undefined ? { 'Content-Type': 'application/json' } : {}),
      },
      body: init.body !== undefined ? JSON.stringify(init.body) : undefined,
      signal: AbortSignal.timeout(15_000),
    })
  } catch (error) {
    throw new ControlPlaneError(
      `control plane unreachable: ${error instanceof Error ? error.message : String(error)}`,
      502
    )
  }

  const text = await response.text()
  let json: unknown
  try {
    json = text ? JSON.parse(text) : undefined
  } catch {
    json = undefined
  }
  if (!response.ok) {
    const body = (json ?? {}) as { error?: string; code?: string }
    throw new ControlPlaneError(
      body.error ?? `control plane answered ${response.status}`,
      response.status,
      body.code
    )
  }
  return json as T
}

const ref = (value: string) => encodeURIComponent(value)

export const controlPlane = {
  list: () => cp<MultibaseProject[]>('/projects'),
  get: (r: string) => cp<MultibaseProject>(`/projects/${ref(r)}`),
  create: (input: MultibaseCreateInput) =>
    cp<MultibaseProject>('/projects', { method: 'POST', body: input }),
  remove: (r: string) => cp<MultibaseProject>(`/projects/${ref(r)}`, { method: 'DELETE' }),
  pause: (r: string) => cp<MultibaseProject>(`/projects/${ref(r)}/pause`, { method: 'POST' }),
  resume: (r: string) => cp<MultibaseProject>(`/projects/${ref(r)}/resume`, { method: 'POST' }),
  health: (r: string) => cp<MultibaseHealth>(`/projects/${ref(r)}/health`),
  keys: (r: string) => cp<MultibaseKeys>(`/projects/${ref(r)}/keys`),
  /** REQUESTED contract: `{ connection_string }` for the project's dash_<ref> role. */
  connection: (r: string) => cp<{ connection_string: string }>(`/projects/${ref(r)}/connection`),
}
