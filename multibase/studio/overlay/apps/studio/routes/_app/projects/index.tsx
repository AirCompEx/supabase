import { createFileRoute } from '@tanstack/react-router'

import { MultibaseProjectList } from '@/components/interfaces/Multibase/MultibaseProjectList'

export const Route = createFileRoute('/_app/projects/')({
  component: MultibaseProjectList,
  head: () => ({ meta: [{ title: 'Projects | multibase' }] }),
  staticData: { defaultLayoutHeaderTitle: 'Projects' },
})
