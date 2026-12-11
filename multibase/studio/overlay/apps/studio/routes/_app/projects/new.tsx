import { createFileRoute } from '@tanstack/react-router'

import { MultibaseNewProject } from '@/components/interfaces/Multibase/MultibaseNewProject'

export const Route = createFileRoute('/_app/projects/new')({
  component: MultibaseNewProject,
  head: () => ({ meta: [{ title: 'New project | multibase' }] }),
  staticData: { defaultLayoutHeaderTitle: 'New project' },
})
