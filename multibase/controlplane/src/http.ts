import { request } from 'node:http';

export interface HttpResult {
  status: number;
  body: string;
}

export interface HttpOptions {
  method?: string;
  host?: string;
  port?: number;
  socketPath?: string;
  path: string;
  headers?: Record<string, string>;
  body?: unknown;
  timeoutMs?: number;
  // The response is buffered in memory, so it is capped: past this many bytes the request is aborted and the call fails.
  maxBytes?: number;
  // Status-only probes: the body is read off the wire and thrown away (never buffered, never counted against maxBytes); body is ''.
  discardBody?: boolean;
}

export const DEFAULT_MAX_RESPONSE_BYTES = 8 * 1024 * 1024;

// One minimal HTTP client for every internal call (Docker socket, Caddy admin socket, storage, GoTrue via Caddy).
// It never follows redirects, always carries a timeout and never buffers more than maxBytes of a response.
export function httpCall(opts: HttpOptions): Promise<HttpResult> {
  return new Promise((resolve, rejectRaw) => {
    let failure: Error | undefined; // set by us before destroying the socket, so the socket's own "aborted" error does not mask it
    const reject = (err: unknown): void => rejectRaw(failure ?? err);
    const payload = opts.body === undefined ? undefined : typeof opts.body === 'string' ? opts.body : JSON.stringify(opts.body);
    const headers: Record<string, string> = { ...opts.headers };
    if (payload !== undefined) {
      headers['content-length'] = String(Buffer.byteLength(payload));
      if (!headers['content-type'] && typeof opts.body !== 'string') headers['content-type'] = 'application/json';
    }
    const req = request(
      {
        method: opts.method ?? 'GET',
        path: opts.path,
        headers,
        ...(opts.socketPath ? { socketPath: opts.socketPath } : { host: opts.host, port: opts.port }),
      },
      (res) => {
        const status = res.statusCode ?? 0;
        if (opts.discardBody) {
          res.on('end', () => resolve({ status, body: '' }));
          res.on('error', reject);
          res.resume();
          return;
        }
        const max = opts.maxBytes ?? DEFAULT_MAX_RESPONSE_BYTES;
        const chunks: Buffer[] = [];
        let size = 0;
        res.on('data', (c: Buffer) => {
          size += c.length;
          if (size > max) {
            chunks.length = 0;
            failure = new Error(`response to ${opts.method ?? 'GET'} ${opts.path} exceeds ${max} bytes`);
            req.destroy(failure);
            return;
          }
          chunks.push(c);
        });
        res.on('end', () => (failure ? reject(failure) : resolve({ status, body: Buffer.concat(chunks).toString('utf8') })));
        res.on('error', reject);
      },
    );
    req.setTimeout(opts.timeoutMs ?? 15_000, () => req.destroy(new Error(`timeout calling ${opts.method ?? 'GET'} ${opts.path}`)));
    req.on('error', reject);
    if (payload !== undefined) req.write(payload);
    req.end();
  });
}

export function parseJson(text: string): unknown {
  if (text.length === 0) return undefined;
  try {
    return JSON.parse(text) as unknown;
  } catch {
    return undefined;
  }
}

export const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

export async function retry<T>(label: string, attempts: number, delayMs: number, fn: () => Promise<T>): Promise<T> {
  let last: unknown;
  for (let i = 0; i < attempts; i++) {
    try {
      return await fn();
    } catch (err) {
      last = err;
      await sleep(delayMs);
    }
  }
  throw new Error(`${label} failed after ${attempts} attempts: ${last instanceof Error ? last.message : String(last)}`);
}
