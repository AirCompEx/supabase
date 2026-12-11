import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'

import type {
  MultibaseHealth,
  MultibaseProject,
  MultibaseStatus,
} from '@/lib/api/multibase/types'
import type { CreateProjectInput } from '@/lib/api/multibase/schemas'
import { BASE_PATH } from '@/lib/constants'

export class MultibaseApiError extends Error {
  constructor(
    message: string,
    public status: number,
    public fields?: Record<string, string[] | undefined>
  ) {
    super(message)
  }
}

async function call<T>(path: string, init?: RequestInit): Promise<T> {
  const response = await fetch(`${BASE_PATH}/api/multibase${path}`, {
    ...init,
    headers: { 'Content-Type': 'application/json', ...init?.headers },
  })
  const body = (await response.json().catch(() => undefined)) as
    | { error?: { message?: string; fields?: Record<string, string[]> } }
    | undefined
  if (!response.ok) {
    throw new MultibaseApiError(
      body?.error?.message ?? `Request failed (${response.status})`,
      response.status,
      body?.error?.fields
    )
  }
  return body as T
}

const keys = {
  all: ['multibase'] as const,
  list: () => ['multibase', 'projects'] as const,
  project: (ref: string) => ['multibase', 'project', ref] as const,
  health: (ref: string) => ['multibase', 'health', ref] as const,
}

export const TRANSITIONAL: MultibaseStatus[] = ['CREATING', 'PAUSING', 'RESUMING', 'DELETING']
export const isTransitional = (status?: MultibaseStatus) => !!status && TRANSITIONAL.includes(status)

export const useMultibaseProjects = () =>
  useQuery({
    queryKey: keys.list(),
    queryFn: () => call<MultibaseProject[]>('/projects'),
    refetchInterval: (query) => (query.state.data?.some((p) => isTransitional(p.status)) ? 2000 : false),
  })

export const useMultibaseProject = (ref?: string) =>
  useQuery({
    queryKey: keys.project(ref ?? ''),
    queryFn: () => call<MultibaseProject>(`/projects/${ref}`),
    enabled: !!ref,
    refetchInterval: (query) => (isTransitional(query.state.data?.status) ? 2000 : false),
  })

// `status` is part of the key: a lifecycle change must not show the previous status's probes
export const useMultibaseHealth = (ref?: string, status?: MultibaseStatus, enabled = true) =>
  useQuery({
    queryKey: [...keys.health(ref ?? ''), status],
    queryFn: () => call<MultibaseHealth>(`/projects/${ref}/health`),
    enabled: !!ref && enabled,
    refetchInterval: 15_000,
  })

export const useCreateMultibaseProject = () => {
  const queryClient = useQueryClient()
  return useMutation({
    mutationFn: (input: CreateProjectInput) =>
      call<MultibaseProject>('/projects', { method: 'POST', body: JSON.stringify(input) }),
    onSuccess: () => queryClient.invalidateQueries({ queryKey: keys.all }),
  })
}

export const useMultibaseProjectAction = (action: 'pause' | 'resume' | 'delete') => {
  const queryClient = useQueryClient()
  return useMutation({
    mutationFn: (ref: string) =>
      action === 'delete'
        ? call<MultibaseProject>(`/projects/${ref}`, { method: 'DELETE' })
        : call<MultibaseProject>(`/projects/${ref}/${action}`, { method: 'POST' }),
    onSuccess: () => {
      // Studio's own project cache must follow the lifecycle too
      void queryClient.invalidateQueries({ queryKey: keys.all })
      void queryClient.invalidateQueries({ queryKey: ['project'] })
      void queryClient.invalidateQueries({ queryKey: ['all-projects-infinite'] })
    },
  })
}
