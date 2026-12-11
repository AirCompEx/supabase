import { createFileRoute } from '@tanstack/react-router'

import { parseJsonBody } from '@/lib/api/apiHelpers'
import { createApiHandlers } from '@/lib/api/apiWrapper'
import { controlPlane } from '@/lib/api/multibase/controlplane'
import { rejectCrossSite } from '@/lib/api/multibase/csrf'
import { createProjectSchema } from '@/lib/api/multibase/schemas'

// multibase: project list + create, straight onto the control plane. Studio has no login of its
// own (the gateway's basic auth is the boundary), so there is no per-request user check here.
export const Route = createFileRoute('/api/multibase/projects/')({
  server: {
    handlers: createApiHandlers({
      GET: async () => Response.json(await controlPlane.list()),
      POST: async ({ request }) => {
        const refused = rejectCrossSite(request)
        if (refused) return refused
        const parsed = createProjectSchema.safeParse(await parseJsonBody(request))
        if (!parsed.success) {
          return Response.json(
            { error: { message: 'Invalid project', fields: parsed.error.flatten().fieldErrors } },
            { status: 400 }
          )
        }
        return Response.json(await controlPlane.create(parsed.data), { status: 202 })
      },
    }),
  },
})
