import { currentProject } from './context'
import { controlPlane, ControlPlaneError } from './controlplane'

/**
 * multibase: the dash_<ref> connection string for the project this request is about, fetched from
 * the control plane on every call (never stored in Studio). Read-only callers get a session that
 * defaults to read-only transactions.
 *
 * That read-only default is a CONVENIENCE, not a security boundary: the SQL text itself can run
 * `SET default_transaction_read_only = off` (or `SET TRANSACTION READ WRITE`). The trusted owner
 * has the full SQL editor on dash_<ref> anyway; the boundary is the per-project role (it can only
 * connect to its own database). A really read-only role would be a separate dash_ro_<ref> role,
 * not built.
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
