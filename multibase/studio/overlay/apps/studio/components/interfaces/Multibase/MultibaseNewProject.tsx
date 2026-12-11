import { zodResolver } from '@hookform/resolvers/zod'
import { Link, useNavigate } from '@tanstack/react-router'
import { Controller, useForm } from 'react-hook-form'
import { toast } from 'sonner'
import { Button, Input, Switch } from 'ui'
import { PageContainer } from 'ui-patterns/PageContainer'

import { MultibaseApiError, useCreateMultibaseProject } from './api'
import { createProjectSchema, type CreateProjectInput } from '@/lib/api/multibase/schemas'

const SERVICES = [
  {
    key: 'realtime',
    title: 'Realtime',
    description: 'Broadcast, presence and Postgres changes over websockets.',
  },
  {
    key: 'storage',
    title: 'Storage',
    description: 'File buckets with access rules.',
  },
  {
    key: 'functions',
    title: 'Edge Functions',
    description: 'Server-side TypeScript functions.',
  },
] as const

export const MultibaseNewProject = () => {
  const navigate = useNavigate()
  const { mutate: create, isPending } = useCreateMultibaseProject()
  const {
    register,
    control,
    handleSubmit,
    setError,
    formState: { errors },
  } = useForm<CreateProjectInput>({
    resolver: zodResolver(createProjectSchema),
    defaultValues: { name: '', realtime: false, storage: false, functions: false },
  })

  const onSubmit = handleSubmit((values) =>
    create(values, {
      onSuccess: (project) =>
        void navigate({ to: '/project/$ref', params: { ref: project.ref } }),
      onError: (error) => {
        if (error instanceof MultibaseApiError && error.fields?.name?.[0]) {
          setError('name', { message: error.fields.name[0] })
        } else {
          toast.error(`Could not create the project: ${error.message}`)
        }
      },
    })
  )

  return (
    <PageContainer size="small">
      <h1 className="pb-6 pt-10 text-2xl text-foreground">New project</h1>
      <form onSubmit={onSubmit} noValidate className="flex flex-col gap-6 pb-10">
        <div className="flex flex-col gap-2">
          <label htmlFor="project-name" className="text-sm text-foreground">
            Project name
          </label>
          <Input
            id="project-name"
            autoFocus
            autoComplete="off"
            placeholder="My project"
            aria-invalid={!!errors.name}
            aria-describedby={errors.name ? 'project-name-error' : undefined}
            {...register('name')}
          />
          {errors.name && (
            <p id="project-name-error" role="alert" className="text-xs text-destructive">
              {errors.name.message}
            </p>
          )}
        </div>

        <fieldset className="flex flex-col divide-y rounded-md border">
          <legend className="sr-only">Services</legend>
          {SERVICES.map(({ key, title, description }) => (
            <div key={key} className="flex items-center justify-between gap-4 p-4">
              <div>
                <label htmlFor={`svc-${key}`} className="text-sm text-foreground">
                  {title}
                </label>
                <p className="text-xs text-foreground-lighter">{description}</p>
              </div>
              <Controller
                control={control}
                name={key}
                render={({ field }) => (
                  <Switch
                    id={`svc-${key}`}
                    checked={!!field.value}
                    onCheckedChange={(checked) => field.onChange(checked)}
                  />
                )}
              />
            </div>
          ))}
        </fieldset>
        <p className="text-xs text-foreground-lighter">
          Database, Auth and the REST API are always on. Credentials are generated for you.
        </p>

        <div className="flex justify-end gap-2">
          <Button asChild variant="default">
            <Link to="/projects">Cancel</Link>
          </Button>
          <Button variant="primary" type="submit" loading={isPending}>
            Create project
          </Button>
        </div>
      </form>
    </PageContainer>
  )
}
