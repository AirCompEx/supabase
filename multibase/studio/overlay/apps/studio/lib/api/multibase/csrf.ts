/**
 * multibase: Studio has no login of its own; the gateway's basic auth is the boundary. A browser
 * re-sends cached basic-auth credentials on cross-site requests, so a state-changing route must
 * refuse requests that did not come from Studio's own pages. Returns a 403 Response, or undefined
 * when the request is same-origin (or not from a browser at all).
 */
export function rejectCrossSite(request: Request): Response | undefined {
  const forbidden = () =>
    Response.json({ error: { message: 'Cross-site request refused' } }, { status: 403 })

  const fetchSite = request.headers.get('sec-fetch-site')
  if (fetchSite) return fetchSite === 'same-origin' || fetchSite === 'none' ? undefined : forbidden()

  const origin = request.headers.get('origin')
  if (!origin) return undefined
  try {
    const host = request.headers.get('x-forwarded-host') ?? request.headers.get('host')
    return new URL(origin).host === host ? undefined : forbidden()
  } catch {
    return forbidden()
  }
}
