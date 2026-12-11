import { Link } from '@tanstack/react-router'
import { LayoutGrid, List, Plus, Search } from 'lucide-react'
import { useMemo, useState } from 'react'
import { Button, cn, Input } from 'ui'
import { PageContainer } from 'ui-patterns/PageContainer'

import { useMultibaseProjects } from './api'
import { enabledServices, StatusBadge } from './StatusBadge'
import type { MultibaseProject } from '@/lib/api/multibase/types'

type SortKey = 'name_asc' | 'name_desc' | 'created_desc' | 'created_asc'

const SORTS: { value: SortKey; label: string }[] = [
  { value: 'name_asc', label: 'Name (A-Z)' },
  { value: 'name_desc', label: 'Name (Z-A)' },
  { value: 'created_desc', label: 'Newest first' },
  { value: 'created_asc', label: 'Oldest first' },
]

const sorters: Record<SortKey, (a: MultibaseProject, b: MultibaseProject) => number> = {
  name_asc: (a, b) => a.name.localeCompare(b.name),
  name_desc: (a, b) => b.name.localeCompare(a.name),
  created_desc: (a, b) => b.created_at.localeCompare(a.created_at),
  created_asc: (a, b) => a.created_at.localeCompare(b.created_at),
}

const ProjectCard = ({ project, list }: { project: MultibaseProject; list: boolean }) => (
  <Link
    to="/project/$ref"
    params={{ ref: project.ref }}
    className={cn(
      'group rounded-md border bg-surface-100 p-4 transition-colors hover:border-foreground-muted focus-visible:outline-2',
      list ? 'flex flex-wrap items-center gap-x-6 gap-y-2' : 'flex flex-col gap-3'
    )}
  >
    <div className={cn('min-w-0', list && 'flex-1')}>
      <p className="truncate text-sm font-medium text-foreground">{project.name}</p>
      <p className="truncate font-mono text-xs text-foreground-lighter">{project.ref}</p>
    </div>
    <div className={cn('flex flex-wrap items-center gap-1.5', list && 'flex-1')}>
      {enabledServices(project).map((service) => (
        <span
          key={service}
          className="rounded bg-surface-300 px-1.5 py-0.5 text-xs text-foreground-light"
        >
          {service}
        </span>
      ))}
    </div>
    <span className="self-start">
      <StatusBadge status={project.status} />
    </span>
  </Link>
)

export const MultibaseProjectList = () => {
  const { data, isPending, error, refetch } = useMultibaseProjects()
  const [search, setSearch] = useState('')
  const [sort, setSort] = useState<SortKey>('name_asc')
  const [layout, setLayout] = useState<'grid' | 'list'>('grid')

  const projects = useMemo(() => {
    const needle = search.trim().toLowerCase()
    return (data ?? [])
      .filter((p) => !needle || p.name.toLowerCase().includes(needle) || p.ref.includes(needle))
      .sort(sorters[sort])
  }, [data, search, sort])

  return (
    <PageContainer>
      <div className="flex items-center justify-between gap-4 pb-6 pt-10">
        <h1 className="text-2xl text-foreground">Projects</h1>
        <Button asChild variant="primary" icon={<Plus />}>
          <Link to="/projects/new">New project</Link>
        </Button>
      </div>
      <div className="flex flex-col gap-4 pb-10">
          <div className="flex flex-wrap items-center gap-2">
            <div className="relative w-full sm:w-64">
              <Search
                size={14}
                className="pointer-events-none absolute left-2.5 top-1/2 -translate-y-1/2 text-foreground-lighter"
              />
              <Input
                aria-label="Search projects"
                placeholder="Search for a project"
                className="pl-8"
                value={search}
                onChange={(event) => setSearch(event.target.value)}
              />
            </div>
            <select
              aria-label="Sort projects"
              className="h-[34px] rounded-md border bg-surface-100 px-2 py-1 text-sm leading-normal text-foreground"
              value={sort}
              onChange={(event) => setSort(event.target.value as SortKey)}
            >
              {SORTS.map((s) => (
                <option key={s.value} value={s.value}>
                  {s.label}
                </option>
              ))}
            </select>
            <div className="ml-auto flex gap-1">
              <Button
                variant={layout === 'grid' ? 'default' : 'text'}
                aria-label="Grid view"
                aria-pressed={layout === 'grid'}
                icon={<LayoutGrid />}
                onClick={() => setLayout('grid')}
              />
              <Button
                variant={layout === 'list' ? 'default' : 'text'}
                aria-label="List view"
                aria-pressed={layout === 'list'}
                icon={<List />}
                onClick={() => setLayout('list')}
              />
            </div>
          </div>

          {isPending ? (
            <p className="text-sm text-foreground-lighter" role="status">
              Loading projects...
            </p>
          ) : error ? (
            <div className="rounded-md border border-destructive p-4 text-sm" role="alert">
              <p className="text-destructive">Could not load projects: {error.message}</p>
              <Button className="mt-2" onClick={() => void refetch()}>
                Retry
              </Button>
            </div>
          ) : projects.length === 0 ? (
            <div className="rounded-md border border-dashed p-10 text-center">
              <p className="text-sm text-foreground">
                {data?.length ? 'No project matches your search' : 'No projects yet'}
              </p>
              {!data?.length && (
                <Button asChild className="mt-3" variant="primary" icon={<Plus />}>
                  <Link to="/projects/new">Create your first project</Link>
                </Button>
              )}
            </div>
          ) : (
            <ul
              className={cn(
                'grid gap-3',
                layout === 'grid' ? 'grid-cols-1 sm:grid-cols-2 lg:grid-cols-3' : 'grid-cols-1'
              )}
            >
              {projects.map((project) => (
                <li key={project.ref} className="min-w-0">
                  <ProjectCard project={project} list={layout === 'list'} />
                </li>
              ))}
            </ul>
          )}
      </div>
    </PageContainer>
  )
}
