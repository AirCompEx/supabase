import { controlPlane, ControlPlaneError, isMultibase } from './controlplane'
import type { MultibaseKeys, MultibaseProject } from './types'

/**
 * multibase: the project a server request is about. `createApiHandlers` loads it for every route
 * that carries a `$ref` param and runs the handler inside it, so the upstream self-hosted helpers
 * (pg-meta query, admin client, settings, api keys) can stay synchronous and parameterless.
 */
export type ProjectContext = { ref: string; project: MultibaseProject; keys: MultibaseKeys }

type Als = { getStore(): ProjectContext | undefined; run<T>(ctx: ProjectContext, fn: () => T): T }

let als: Als | undefined
function store(): Als | undefined {
  if (als) return als
  // `process.getBuiltinModule` instead of a static `node:async_hooks` import: apiWrapper is also
  // reachable from client bundles, where a static import would not build.
  const getBuiltin = (globalThis as { process?: { getBuiltinModule?: (id: string) => unknown } })
    .process?.getBuiltinModule
  if (typeof getBuiltin !== 'function') return undefined
  const mod = getBuiltin('node:async_hooks') as {
    AsyncLocalStorage: new () => Als
  }
  als = new mod.AsyncLocalStorage()
  return als
}

export const currentProject = () => store()?.getStore()

const REF_PATTERN = /^[a-z]{10}$/
const CACHE_MS = 10_000
const cache = new Map<string, { at: number; ctx: ProjectContext }>()

export async function loadProjectContext(ref: string): Promise<ProjectContext> {
  if (!REF_PATTERN.test(ref)) throw new ControlPlaneError('project not found', 404, 'not_found')
  const hit = cache.get(ref)
  if (hit && Date.now() - hit.at < CACHE_MS) return hit.ctx
  const [project, keys] = await Promise.all([controlPlane.get(ref), controlPlane.keys(ref)])
  const ctx = { ref, project, keys }
  cache.set(ref, { at: Date.now(), ctx })
  if (cache.size > 200) cache.delete(cache.keys().next().value as string)
  return ctx
}

export function forgetProject(ref: string) {
  cache.delete(ref)
}

/** Runs `fn` inside the project's context when multi-project mode is on and `ref` is a project. */
export async function withProjectContext<T>(
  ref: string | undefined,
  fn: () => Promise<T>
): Promise<T> {
  if (!isMultibase() || !ref) return fn()
  const ctx = await loadProjectContext(ref)
  const s = store()
  return s ? s.run(ctx, fn) : fn()
}
