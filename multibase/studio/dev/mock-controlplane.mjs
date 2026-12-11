#!/usr/bin/env node
// Mock of the multibase control plane (+ a mock project gateway) for developing the Studio patches
// without the real stack. Dev tool only: it hands out fake keys and a fake bearer token.
//
//   node studio/dev/mock-controlplane.mjs
//
// Env:
//   MOCK_PORT            control plane port                     (default 8099)
//   MOCK_GATEWAY_PORT    mock gateway port; answers /auth, /storage, /rest by Host header (8098)
//   MOCK_TOKEN           bearer token the mock expects          (default "mock-token")
//   MOCK_DB_CONTAINER    a throwaway Postgres container: `create database app_<ref>` is run in it on create
//   MOCK_DB_HOST         host name Studio's pg-meta reaches that Postgres by      (default MOCK_DB_CONTAINER)
//   MOCK_DB_PASSWORD     password of user `postgres` in that container    (default "mockpassword")
//   MOCK_STEP_MS         length of a CREATING/PAUSING/RESUMING step (default 3000)
//
// Implements the control plane contract the Studio patches use:
//   GET/POST /api/projects, GET/DELETE /api/projects/:ref, POST .../pause|resume,
//   GET .../health, GET .../keys (with jwt_secret), GET .../connection   <- the requested addition

import { execFile } from 'node:child_process'
import { createServer } from 'node:http'
import { randomBytes, timingSafeEqual } from 'node:crypto'
import { promisify } from 'node:util'

const run = promisify(execFile)
const PORT = Number(process.env.MOCK_PORT ?? 8099)
const GATEWAY_PORT = Number(process.env.MOCK_GATEWAY_PORT ?? 8098)
const TOKEN = process.env.MOCK_TOKEN ?? 'mock-token'
const DB_CONTAINER = process.env.MOCK_DB_CONTAINER
const DB_HOST = process.env.MOCK_DB_HOST ?? DB_CONTAINER ?? 'db'
const DB_PASSWORD = process.env.MOCK_DB_PASSWORD ?? 'mockpassword'
const STEP_MS = Number(process.env.MOCK_STEP_MS ?? 3000)

const safeEqual = (a, b) => a.length === b.length && timingSafeEqual(Buffer.from(a), Buffer.from(b))

/** @type {Map<string, any>} */
const projects = new Map()

const randomRef = () =>
  Array.from(randomBytes(10), (b) => String.fromCharCode(97 + (b % 26))).join('')
const b64 = (o) => Buffer.from(JSON.stringify(o)).toString('base64url')
const fakeJwt = (role) => `${b64({ alg: 'HS256', typ: 'JWT' })}.${b64({ role, iss: 'mock' })}.${randomBytes(16).toString('base64url')}`

const toApi = (p) => ({
  ref: p.ref,
  name: p.name,
  status: p.status,
  realtime: p.realtime,
  storage: p.storage,
  functions: p.functions,
  pooler: 'off',
  created_at: p.created_at,
  updated_at: p.updated_at,
  url: `http://${p.ref}.localhost`,
})

const setStatus = (p, status) => {
  p.status = status
  p.updated_at = new Date().toISOString()
}
const later = (fn) => setTimeout(fn, STEP_MS)

async function psql(sql) {
  if (!DB_CONTAINER) return
  await run('docker', ['exec', DB_CONTAINER, 'psql', '-U', 'postgres', '-v', 'ON_ERROR_STOP=1', '-c', sql])
}

function send(res, status, body) {
  res.writeHead(status, { 'content-type': 'application/json' })
  res.end(body === undefined ? '' : JSON.stringify(body))
}
const fail = (res, status, error, code) => send(res, status, { error, code })

async function readBody(req) {
  let text = ''
  for await (const chunk of req) text += chunk
  return text ? JSON.parse(text) : undefined
}

const control = createServer(async (req, res) => {
  try {
    const url = new URL(req.url ?? '/', 'http://mock')
    if (url.pathname === '/healthz') return send(res, 200, { ok: true })
    if (!url.pathname.startsWith('/api/')) return fail(res, 404, 'not found', 'not_found')
    if (!safeEqual(String(req.headers.authorization ?? ''), `Bearer ${TOKEN}`)) {
      return fail(res, 401, 'missing or wrong bearer token', 'unauthorized')
    }
    const parts = url.pathname.slice('/api/'.length).split('/')
    if (parts[0] !== 'projects') return fail(res, 404, 'no such route', 'not_found')

    if (parts.length === 1) {
      if (req.method === 'GET') return send(res, 200, [...projects.values()].map(toApi))
      if (req.method === 'POST') {
        const body = (await readBody(req)) ?? {}
        const name = typeof body.name === 'string' ? body.name.trim() : ''
        if (!name || name.length > 80) return fail(res, 400, 'body/name must be 1-80 characters', 'validation')
        const ref = randomRef()
        const now = new Date().toISOString()
        const p = {
          ref,
          name,
          status: 'CREATING',
          realtime: body.realtime ? 'shared' : 'off',
          storage: body.storage ? 'shared' : 'off',
          functions: body.functions ? 'dedicated' : 'off',
          created_at: now,
          updated_at: now,
          jwt_secret: randomBytes(24).toString('hex'),
          anon_key: fakeJwt('anon'),
          service_role_key: fakeJwt('service_role'),
        }
        projects.set(ref, p)
        psql(`create database app_${ref}`).then(
          () => later(() => setStatus(p, 'ACTIVE')),
          () => setStatus(p, 'FAILED')
        )
        return send(res, 202, toApi(p))
      }
      return fail(res, 405, 'method not allowed', 'method')
    }

    const p = projects.get(parts[1])
    if (!/^[a-z]{10}$/.test(parts[1] ?? '')) return fail(res, 400, 'params/ref must match pattern', 'validation')
    if (!p) return fail(res, 404, `project ${parts[1]} not found`, 'not_found')
    const sub = parts[2]

    if (!sub && req.method === 'GET') return send(res, 200, toApi(p))
    if (!sub && req.method === 'DELETE') {
      setStatus(p, 'DELETING')
      later(async () => {
        await psql(`drop database if exists app_${p.ref} with (force)`).catch(() => undefined)
        projects.delete(p.ref)
      })
      return send(res, 202, toApi(p))
    }
    if (sub === 'pause' && req.method === 'POST') {
      if (p.status !== 'ACTIVE') return fail(res, 409, `project is ${p.status}`, 'conflict')
      setStatus(p, 'PAUSING')
      later(() => setStatus(p, 'PAUSED'))
      return send(res, 202, toApi(p))
    }
    if (sub === 'resume' && req.method === 'POST') {
      if (p.status !== 'PAUSED') return fail(res, 409, `project is ${p.status}`, 'conflict')
      setStatus(p, 'RESUMING')
      later(() => setStatus(p, 'ACTIVE'))
      return send(res, 202, toApi(p))
    }
    if (sub === 'health' && req.method === 'GET') {
      const on = p.status === 'ACTIVE'
      const svc = (enabled) => ({ enabled, ok: enabled ? on : null, detail: enabled ? (on ? 'healthy' : `project is ${p.status}`) : 'off' })
      return send(res, 200, {
        ref: p.ref,
        ok: on,
        services: {
          database: svc(true),
          auth: svc(true),
          rest: svc(true),
          realtime: svc(p.realtime !== 'off'),
          storage: svc(p.storage !== 'off'),
          functions: svc(p.functions !== 'off'),
          pooler: svc(false),
        },
      })
    }
    if (sub === 'keys' && req.method === 'GET') {
      return send(res, 200, { anon_key: p.anon_key, service_role_key: p.service_role_key, jwt_secret: p.jwt_secret })
    }
    if (sub === 'connection' && req.method === 'GET') {
      return send(res, 200, {
        connection_string: `postgresql://postgres:${encodeURIComponent(DB_PASSWORD)}@${DB_HOST}:5432/app_${p.ref}`,
      })
    }
    return fail(res, 404, 'no such route', 'not_found')
  } catch (error) {
    console.error(error)
    return fail(res, 500, 'internal error', 'internal')
  }
})

// Mock project gateway: what Caddy answers on <ref>.localhost, selected by the Host header.
const gateway = createServer((req, res) => {
  const host = String(req.headers.host ?? '')
  const ref = host.split('.')[0]
  const p = projects.get(ref)
  console.log(`gateway ${req.method} ${req.url} host=${host} apikey=${req.headers.apikey ? 'yes' : 'no'}`)
  if (!p) return fail(res, 404, 'unknown project', 'not_found')
  if (!safeEqual(String(req.headers.apikey ?? ''), p.service_role_key) && !safeEqual(String(req.headers.authorization ?? ''), `Bearer ${p.service_role_key}`)) {
    return fail(res, 401, 'wrong key for this project', 'unauthorized')
  }
  if (req.url?.startsWith('/auth/v1/admin/users')) {
    return send(res, 200, {
      users: [{ id: '00000000-0000-0000-0000-000000000001', aud: 'authenticated', email: `owner@${host}`, created_at: p.created_at, app_metadata: {}, user_metadata: {} }],
      aud: 'authenticated',
    })
  }
  if (req.url?.startsWith('/storage/v1/bucket')) {
    return send(res, 200, [{ id: `bucket-${ref}`, name: `bucket-${ref}`, public: false, created_at: p.created_at, updated_at: p.created_at }])
  }
  if (req.url?.startsWith('/rest/v1/')) return send(res, 200, { swagger: '2.0', info: { title: `rest of ${ref}` }, paths: {} })
  return fail(res, 404, 'no such route', 'not_found')
})

control.listen(PORT, '0.0.0.0', () => console.log(`mock control plane on :${PORT} (token ${TOKEN})`))
gateway.listen(GATEWAY_PORT, '0.0.0.0', () => console.log(`mock gateway on :${GATEWAY_PORT}`))
