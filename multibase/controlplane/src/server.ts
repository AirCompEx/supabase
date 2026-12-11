import { existsSync } from 'node:fs';
import Fastify, { type FastifyInstance } from 'fastify';
import fastifyStatic from '@fastify/static';
import type { Config } from './config.js';
import { safeEqual } from './crypto.js';
import { eraseUser } from './erasure.js';
import { projectHost } from './containers.js';
import { ConflictError, NotFoundError, type Provisioner, ValidationError } from './provision.js';
import type { ProjectRow } from './registry.js';

export function toApi(cfg: Pick<Config, 'domain'>, r: ProjectRow) {
  return {
    ref: r.ref,
    name: r.name,
    status: r.status,
    realtime: r.realtime,
    storage: r.storage,
    functions: r.functions,
    pooler: r.pooler,
    created_at: r.created_at.toISOString(),
    updated_at: r.updated_at.toISOString(),
    url: `http://${projectHost(cfg, r.ref)}`,
  };
}

const refParams = { type: 'object', required: ['ref'], properties: { ref: { type: 'string', pattern: '^[a-z]{10}$' } } } as const;

const createBody = {
  type: 'object',
  required: ['name'],
  additionalProperties: false,
  properties: {
    name: { type: 'string', minLength: 1, maxLength: 80, pattern: '^[^\\u0000-\\u001f\\u007f]+$' },
    realtime: { type: 'boolean', default: false },
    storage: { type: 'boolean', default: false },
    functions: { type: 'boolean', default: false },
  },
} as const;

const userParams = {
  type: 'object',
  required: ['ref', 'userId'],
  properties: {
    ref: { type: 'string', pattern: '^[a-z]{10}$' },
    userId: { type: 'string', pattern: '^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$' },
  },
} as const;

export async function buildServer(p: Provisioner): Promise<FastifyInstance> {
  const { cfg, registry, health } = p.deps;
  const app = Fastify({ logger: { level: 'warn' }, bodyLimit: 16 * 1024 });

  app.setErrorHandler((rawErr: unknown, _req, reply) => {
    const err = rawErr as Error;
    if (err instanceof NotFoundError) return reply.code(404).send({ error: err.message, code: 'not_found' });
    if (err instanceof ConflictError) return reply.code(409).send({ error: err.message, code: 'conflict' });
    if (err instanceof ValidationError) return reply.code(422).send({ error: err.message, code: 'unsupported' });
    const status = (err as { statusCode?: number }).statusCode;
    if (status !== undefined && status >= 400 && status < 500) return reply.code(status).send({ error: err.message, code: 'bad_request' });
    app.log.error(err);
    return reply.code(500).send({ error: 'internal error', code: 'internal' });
  });

  // clients commonly send content-type: application/json with an empty body on DELETE/POST actions
  app.addContentTypeParser('application/json', { parseAs: 'string' }, (_req, body, done) => {
    if (body === '') return done(null, undefined);
    try {
      return done(null, JSON.parse(body as string));
    } catch {
      return done(Object.assign(new Error('invalid JSON body'), { statusCode: 400 }), undefined);
    }
  });

  app.get('/healthz', async () => ({ ok: true }));

  await app.register(
    async (api) => {
      api.addHook('onRequest', async (req, reply) => {
        const header = req.headers.authorization ?? '';
        const supplied = header.startsWith('Bearer ') ? header.slice(7) : '';
        if (!safeEqual(supplied, cfg.token)) return reply.code(401).send({ error: 'missing or wrong bearer token', code: 'unauthorized' });
        return undefined;
      });

      api.post('/projects', { schema: { body: createBody } }, async (req, reply) => {
        const body = req.body as { name: string; realtime: boolean; storage: boolean; functions: boolean };
        const row = await p.create({ ...body, name: body.name.trim() });
        return reply.code(202).send(toApi(cfg, row));
      });

      api.get('/projects', async () => (await registry.list()).map((r) => toApi(cfg, r)));

      api.get('/projects/:ref', { schema: { params: refParams } }, async (req) => toApi(cfg, await p.require((req.params as { ref: string }).ref)));

      api.delete('/projects/:ref', { schema: { params: refParams } }, async (req, reply) => {
        const row = await p.delete((req.params as { ref: string }).ref);
        return reply.code(202).send(toApi(cfg, row));
      });

      api.post('/projects/:ref/pause', { schema: { params: refParams } }, async (req, reply) => {
        const row = await p.pause((req.params as { ref: string }).ref);
        return reply.code(202).send(toApi(cfg, row));
      });

      api.post('/projects/:ref/resume', { schema: { params: refParams } }, async (req, reply) => {
        const row = await p.resume((req.params as { ref: string }).ref);
        return reply.code(202).send(toApi(cfg, row));
      });

      api.get('/projects/:ref/health', { schema: { params: refParams } }, async (req) => {
        const row = await p.require((req.params as { ref: string }).ref);
        return health.check(row, registry.secretsOf(row));
      });

      api.get('/projects/:ref/keys', { schema: { params: refParams } }, async (req) => {
        const s = registry.secretsOf(await p.require((req.params as { ref: string }).ref));
        return { anon_key: s.anon_key, service_role_key: s.service_role_key };
      });

      // owner-run by scripts/rotate-realtime-key.mjs after DB_ENC_KEY changes; idempotent
      api.post('/realtime/reregister', async () => p.reregisterRealtimeTenants());

      api.delete('/projects/:ref/users/:userId', { schema: { params: userParams } }, async (req) => {
        const { ref, userId } = req.params as { ref: string; userId: string };
        const row = await p.require(ref);
        if (row.status !== 'ACTIVE') throw new ConflictError(`project is ${row.status}; user erasure needs an ACTIVE project`);
        return p.locked(ref, () => eraseUser({ cfg, db: p.deps.db, storage: p.deps.storage }, row, registry.secretsOf(row), userId));
      });
    },
    { prefix: '/api' },
  );

  if (existsSync(cfg.uiDir)) {
    await app.register(fastifyStatic, { root: cfg.uiDir, wildcard: true, allowedPath: (pathName) => !pathName.startsWith('/dev/') });
  }
  app.setNotFoundHandler((req, reply) => {
    if (req.url.startsWith('/api/')) return reply.code(404).send({ error: 'no such route', code: 'not_found' });
    return reply.code(404).type('text/plain').send('not found');
  });

  return app;
}
