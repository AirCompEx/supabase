import { createFileRoute } from '@tanstack/react-router'

import { createApiHandlers } from '@/lib/api/apiWrapper'
import { forgetProject } from '@/lib/api/multibase/context'
import { controlPlane } from '@/lib/api/multibase/controlplane'
import { rejectCrossSite } from '@/lib/api/multibase/csrf'
import { projectRefSchema } from '@/lib/api/multibase/schemas'

const invalid = () => Response.json({ error: { message: 'Invalid project ref' } }, { status: 400 })

export const Route = createFileRoute('/api/multibase/projects/$id/')({
  server: {
    handlers: createApiHandlers({
      GET: async ({ params }) => {
        const ref = projectRefSchema.safeParse(params.id)
        if (!ref.success) return invalid()
        return Response.json(await controlPlane.get(ref.data))
      },
      DELETE: async ({ request, params }) => {
        const refused = rejectCrossSite(request)
        if (refused) return refused
        const ref = projectRefSchema.safeParse(params.id)
        if (!ref.success) return invalid()
        forgetProject(ref.data)
        return Response.json(await controlPlane.remove(ref.data), { status: 202 })
      },
    }),
  },
})
