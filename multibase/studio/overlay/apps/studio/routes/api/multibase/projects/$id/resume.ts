import { createFileRoute } from '@tanstack/react-router'

import { createApiHandlers } from '@/lib/api/apiWrapper'
import { forgetProject } from '@/lib/api/multibase/context'
import { controlPlane } from '@/lib/api/multibase/controlplane'
import { rejectCrossSite } from '@/lib/api/multibase/csrf'
import { projectRefSchema } from '@/lib/api/multibase/schemas'

export const Route = createFileRoute('/api/multibase/projects/$id/resume')({
  server: {
    handlers: createApiHandlers({
      POST: async ({ request, params }) => {
        const refused = rejectCrossSite(request)
        if (refused) return refused
        const ref = projectRefSchema.safeParse(params.id)
        if (!ref.success) {
          return Response.json({ error: { message: 'Invalid project ref' } }, { status: 400 })
        }
        forgetProject(ref.data)
        return Response.json(await controlPlane.resume(ref.data), { status: 202 })
      },
    }),
  },
})
