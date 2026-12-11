import { Badge } from 'ui'

import type { MultibaseProject, MultibaseStatus } from '@/lib/api/multibase/types'

const LABEL: Record<MultibaseStatus, string> = {
  ACTIVE: 'Active',
  CREATING: 'Creating',
  PAUSING: 'Pausing',
  PAUSED: 'Paused',
  RESUMING: 'Resuming',
  DELETING: 'Deleting',
  FAILED: 'Failed',
}

export const StatusBadge = ({ status }: { status: MultibaseStatus }) => (
  <Badge
    variant={
      status === 'ACTIVE'
        ? 'success'
        : status === 'FAILED'
          ? 'destructive'
          : status === 'PAUSED'
            ? 'default'
            : 'warning'
    }
  >
    {LABEL[status]}
  </Badge>
)

/** Services enabled for the project (database and auth/rest are always on). */
export const enabledServices = (p: MultibaseProject) =>
  [
    'Database',
    'Auth',
    'REST',
    p.realtime !== 'off' && 'Realtime',
    p.storage !== 'off' && 'Storage',
    p.functions !== 'off' && 'Edge Functions',
  ].filter(Boolean) as string[]
