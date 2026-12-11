import { createFileRoute } from '@tanstack/react-router'

import { createApiHandlers } from '@/lib/api/apiWrapper'
import { controlPlane } from '@/lib/api/multibase/controlplane'
import { projectRefSchema } from '@/lib/api/multibase/schemas'

export const Route = createFileRoute('/api/multibase/projects/$id/health')({
  server: {
    handlers: createApiHandlers({
      GET: async ({ params }) => {
        const ref = projectRefSchema.safeParse(params.id)
        if (!ref.success) {
          return Response.json({ error: { message: 'Invalid project ref' } }, { status: 400 })
        }
        return Response.json(await controlPlane.health(ref.data))
      },
    }),
  },
})
