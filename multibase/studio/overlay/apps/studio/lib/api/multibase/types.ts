// Types shared by the multibase server helpers and the multibase UI.
// They mirror the control plane's JSON (multibase README, "API").

export type MultibaseStatus =
  | 'CREATING'
  | 'ACTIVE'
  | 'PAUSING'
  | 'PAUSED'
  | 'RESUMING'
  | 'DELETING'
  | 'FAILED'

export type MultibaseProject = {
  ref: string
  name: string
  status: MultibaseStatus
  realtime: 'off' | 'shared' | 'dedicated'
  storage: 'off' | 'shared' | 'dedicated'
  functions: 'off' | 'dedicated'
  pooler: 'off' | 'shared'
  created_at: string
  updated_at?: string
  url: string
}

export type MultibaseServiceName =
  | 'database'
  | 'auth'
  | 'rest'
  | 'realtime'
  | 'storage'
  | 'functions'
  | 'pooler'

export type MultibaseServiceHealth = { enabled: boolean; ok: boolean | null; detail: string }

export type MultibaseHealth = {
  ref: string
  ok: boolean
  services: Record<MultibaseServiceName, MultibaseServiceHealth>
}

export type MultibaseKeys = {
  anon_key: string
  service_role_key: string
  /** Requested contract addition; absent until the control plane returns it. */
  jwt_secret?: string
}

export type MultibaseCreateInput = {
  name: string
  realtime: boolean
  storage: boolean
  functions: boolean
}
