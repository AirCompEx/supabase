import { currentProject } from './context'
import { controlPlane, ControlPlaneError } from './controlplane'

/**
 * multibase: the dash_<ref> connection string for the project this request is about, fetched from
 * the control plane on every call (never stored in Studio). Read-only callers get a session that
 * defaults to read-only transactions.
 */
export async function getMultibaseConnectionString({ readOnly }: { readOnly: boolean }) {
  const ctx = currentProject()
  if (!ctx) throw new ControlPlaneError('no project selected for this request', 400)
  const { connection_string } = await controlPlane.connection(ctx.ref)
  if (!readOnly) return connection_string
  const url = new URL(connection_string)
  url.searchParams.set('options', '-c default_transaction_read_only=on')
  return url.toString()
}
