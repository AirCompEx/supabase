import type { ApiHandler } from '../apiWrapper'
import { isMultibase } from './controlplane'
import { withProjectContext } from './context'

const REF_PATTERN = /^[a-z]{10}$/

/**
 * multibase: the AI routes (`/api/ai/code/complete`, `/api/ai/sql/generate-v4`) have no `$ref` in their path, so
 * `createApiHandlers` cannot select a project for them and `executeQuery` would throw "no project selected". They
 * do carry `projectRef` in the JSON body: it must be a ref (10 lowercase letters) that the control plane knows
 * (an unknown ref answers 404 from `loadProjectContext`), and the handler runs inside that project's context, so its
 * SQL goes to that project's `dash_<ref>` connection and no other. Without CONTROLPLANE_URL it is a pass-through.
 */
export function withBodyProjectRef(handler: ApiHandler): ApiHandler {
  return async (ctx) => {
    if (!isMultibase()) return handler(ctx)
    let projectRef: unknown
    try {
      // a clone: the handler still reads the body itself
      projectRef = ((await ctx.request.clone().json()) as { projectRef?: unknown } | null)?.projectRef
    } catch {
      projectRef = undefined
    }
    if (typeof projectRef !== 'string' || !REF_PATTERN.test(projectRef)) {
      return Response.json(
        { error: { message: 'projectRef must be a project ref (10 lowercase letters)' } },
        { status: 400 }
      )
    }
    return withProjectContext(projectRef, () => handler(ctx))
  }
}
