import { useNavigate, useParams } from '@tanstack/react-router'
import { Activity, Check, Copy, Pause, Play, Trash2 } from 'lucide-react'
import { useState } from 'react'
import { toast } from 'sonner'
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
  Button,
  cn,
  Popover,
  PopoverContent,
  PopoverTrigger,
} from 'ui'
import { PageContainer } from 'ui-patterns/PageContainer'

import {
  isTransitional,
  MultibaseApiError,
  useMultibaseHealth,
  useMultibaseProject,
  useMultibaseProjectAction,
} from './api'
import { StatusBadge } from './StatusBadge'
import { DynamicLink } from '@/components/ui/DynamicLink'
import type { MultibaseServiceName, MultibaseStatus } from '@/lib/api/multibase/types'

const SERVICE_LABELS: [MultibaseServiceName, string][] = [
  ['database', 'Database'],
  ['rest', 'PostgREST'],
  ['auth', 'Auth'],
  ['realtime', 'Realtime'],
  ['storage', 'Storage'],
  ['functions', 'Edge Functions'],
]

// `db` tools only need the project's database, which a paused project keeps
const TOOLS = [
  { label: 'Table Editor', path: 'editor', db: true },
  { label: 'SQL Editor', path: 'sql/new', db: true },
  { label: 'Authentication', path: 'auth/users', db: false },
  { label: 'Storage', path: 'storage/files', db: false },
  { label: 'Database', path: 'database/tables', db: true },
]

const ServiceHealthPopover = ({
  projectRef,
  status,
}: {
  projectRef: string
  status: MultibaseStatus
}) => {
  const { data, isPending, error } = useMultibaseHealth(projectRef, status)
  return (
    <Popover>
      <PopoverTrigger asChild>
        <Button icon={<Activity />} aria-label="Service health">
          Service health
        </Button>
      </PopoverTrigger>
      <PopoverContent align="start" className="w-80 p-0">
        <ul className="divide-y text-sm" aria-live="polite">
          {isPending && <li className="p-3 text-foreground-lighter">Checking services...</li>}
          {error && <li className="p-3 text-destructive">Health check failed: {error.message}</li>}
          {data &&
            SERVICE_LABELS.map(([key, label]) => {
              const service = data.services[key]
              if (!service) return null
              const state = !service.enabled ? 'Off' : service.ok ? 'Healthy' : 'Unhealthy'
              return (
                <li key={key} className="flex items-start justify-between gap-3 p-3">
                  <span className="text-foreground">{label}</span>
                  <span className="min-w-0 text-right">
                    <span
                      className={cn(
                        'text-xs',
                        !service.enabled
                          ? 'text-foreground-lighter'
                          : service.ok
                            ? 'text-brand'
                            : 'text-destructive'
                      )}
                    >
                      {state}
                    </span>
                    {service.enabled && !service.ok && (
                      <span className="block truncate text-xs text-foreground-lighter">
                        {service.detail}
                      </span>
                    )}
                  </span>
                </li>
              )
            })}
        </ul>
      </PopoverContent>
    </Popover>
  )
}

export const MultibaseProjectHome = () => {
  const { ref } = useParams({ strict: false }) as { ref?: string }
  const navigate = useNavigate()
  const { data: project, isPending, error } = useMultibaseProject(ref)
  const pause = useMultibaseProjectAction('pause')
  const resume = useMultibaseProjectAction('resume')
  const remove = useMultibaseProjectAction('delete')
  const [copied, setCopied] = useState(false)
  const [confirmDelete, setConfirmDelete] = useState(false)

  if (isPending) {
    return (
      <PageContainer className="pt-10">
        <p className="text-sm text-foreground-lighter" role="status">
          Loading project...
        </p>
      </PageContainer>
    )
  }
  if (error || !project) {
    const notFound = error instanceof MultibaseApiError && error.status === 404
    return (
      <PageContainer className="pt-10">
        <p className="text-sm text-destructive" role="alert">
          {notFound ? 'This project does not exist.' : `Could not load the project: ${error?.message}`}
        </p>
        <Button className="mt-3" onClick={() => void navigate({ to: '/projects' })}>
          All projects
        </Button>
      </PageContainer>
    )
  }

  const busy = isTransitional(project.status)
  const copyUrl = async () => {
    try {
      await navigator.clipboard.writeText(project.url)
      setCopied(true)
      setTimeout(() => setCopied(false), 1500)
    } catch {
      toast.error('Could not copy to the clipboard')
    }
  }
  const run = (mutation: typeof pause, done: string) =>
    mutation.mutate(project.ref, {
      onSuccess: () => toast.success(done),
      onError: (e) => toast.error(e.message),
    })

  return (
    <PageContainer className="pb-10 pt-10">
      <div className="flex flex-wrap items-start justify-between gap-4">
        <div className="min-w-0">
          <div className="flex items-center gap-3">
            <h1 className="truncate text-2xl text-foreground">{project.name}</h1>
            <StatusBadge status={project.status} />
          </div>
          <div className="mt-2 flex flex-wrap items-center gap-2">
            <code className="text-sm text-foreground-light" data-testid="api-url">
              {project.url}
            </code>
            <Button
              icon={copied ? <Check /> : <Copy />}
              onClick={() => void copyUrl()}
              aria-label="Copy API URL"
            >
              {copied ? 'Copied' : 'Copy'}
            </Button>
          </div>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <ServiceHealthPopover projectRef={project.ref} status={project.status} />
          {project.status === 'PAUSED' ? (
            <Button
              variant="primary"
              icon={<Play />}
              loading={resume.isPending}
              onClick={() => run(resume, 'Resuming the project')}
            >
              Resume
            </Button>
          ) : (
            <Button
              icon={<Pause />}
              disabled={busy || project.status !== 'ACTIVE'}
              loading={pause.isPending}
              onClick={() => run(pause, 'Pausing the project')}
            >
              Pause
            </Button>
          )}
          <Button
            variant="danger"
            icon={<Trash2 />}
            disabled={project.status === 'DELETING'}
            onClick={() => setConfirmDelete(true)}
          >
            Delete
          </Button>
        </div>
      </div>

      {project.status === 'PAUSED' && (
        <p className="mt-6 rounded-md border bg-surface-100 p-4 text-sm text-foreground-light">
          This project is paused: its API (REST, Auth, Storage) answers 503 and the dashboard tools
          are off, because the control plane only hands out the database login of an active
          project. The database and all data are kept. Resume it to use the project again.
        </p>
      )}
      {project.status === 'FAILED' && (
        <p className="mt-6 rounded-md border border-destructive p-4 text-sm text-destructive" role="alert">
          Creating this project failed. Delete it and try again.
        </p>
      )}

      <section className="mt-8">
        <div>
          <h2 className="mb-3 text-sm text-foreground-light">Tools</h2>
          <ul className="grid grid-cols-2 gap-3 sm:grid-cols-3 lg:grid-cols-5">
            {TOOLS.map((tool) => {
              const available = project.status === 'ACTIVE'
              return (
                <li key={tool.path}>
                  <DynamicLink
                    href={`/project/${project.ref}/${tool.path}`}
                    className={cn(
                      'block rounded-md border bg-surface-100 p-4 text-sm text-foreground hover:border-foreground-muted',
                      !available && 'pointer-events-none opacity-50'
                    )}
                    aria-disabled={!available}
                    tabIndex={available ? undefined : -1}
                  >
                    {tool.label}
                  </DynamicLink>
                </li>
              )
            })}
          </ul>
        </div>
      </section>

      <AlertDialog open={confirmDelete} onOpenChange={setConfirmDelete}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>Delete {project.name}?</AlertDialogTitle>
            <AlertDialogDescription>
              The database, users and files of this project are deleted for good.
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>Cancel</AlertDialogCancel>
            <AlertDialogAction
              variant="danger"
              onClick={() =>
                remove.mutate(project.ref, {
                  onSuccess: () => {
                    toast.success('Deleting the project')
                    void navigate({ to: '/projects' })
                  },
                  onError: (e) => toast.error(e.message),
                })
              }
            >
              Delete project
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </PageContainer>
  )
}
