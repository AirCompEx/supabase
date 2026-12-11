import { z } from 'zod'

// Same schema validates the New project form (client) and the create route (server).
export const createProjectSchema = z.object({
  name: z
    .string()
    .trim()
    .min(1, 'Give the project a name')
    .max(80, 'At most 80 characters')
    // eslint-disable-next-line no-control-regex
    .regex(/^[^\u0000-\u001f\u007f]+$/, 'No control characters'),
  realtime: z.boolean().default(false),
  storage: z.boolean().default(false),
  functions: z.boolean().default(false),
})

export type CreateProjectInput = z.input<typeof createProjectSchema>

export const projectRefSchema = z.string().regex(/^[a-z]{10}$/)
