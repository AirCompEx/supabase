import { createCipheriv, createDecipheriv, createHmac, randomBytes, randomInt, timingSafeEqual } from 'node:crypto';

export interface ProjectSecrets {
  jwt_secret: string;
  anon_key: string;
  service_role_key: string;
  passwords: {
    auth: string;
    pgrst: string;
    stor: string;
    rt: string;
    fn: string;
    pool: string;
    dash: string;
  };
}

export type KeyRing = ReadonlyMap<number, Buffer>;

const IV_LEN = 12;
const TAG_LEN = 16;

export function randomRef(): string {
  return Array.from({ length: 10 }, () => String.fromCharCode(97 + randomInt(26))).join('');
}

export function randomHex(bytes: number): string {
  return randomBytes(bytes).toString('hex');
}

const b64url = (b: Buffer | string): string => Buffer.from(b).toString('base64url');

export function signJwt(secret: string, claims: Record<string, unknown>): string {
  const head = b64url(JSON.stringify({ alg: 'HS256', typ: 'JWT' }));
  const body = b64url(JSON.stringify(claims));
  const sig = createHmac('sha256', secret).update(`${head}.${body}`).digest();
  return `${head}.${body}.${b64url(sig)}`;
}

export function newProjectSecrets(nowSeconds = Math.floor(Date.now() / 1000)): ProjectSecrets {
  const jwt = randomHex(32);
  const exp = nowSeconds + 10 * 365 * 24 * 3600;
  return {
    jwt_secret: jwt,
    anon_key: signJwt(jwt, { role: 'anon', iss: 'supabase', iat: nowSeconds, exp }),
    service_role_key: signJwt(jwt, { role: 'service_role', iss: 'supabase', iat: nowSeconds, exp }),
    passwords: { auth: randomHex(24), pgrst: randomHex(24), stor: randomHex(24), rt: randomHex(24), fn: randomHex(24), pool: randomHex(24), dash: randomHex(24) },
  };
}

// Layout: key id (1 byte) | iv (12) | GCM tag (16) | ciphertext.
export function encryptSecrets(keys: KeyRing, keyId: number, secrets: ProjectSecrets): Buffer {
  const key = keys.get(keyId);
  if (!key) throw new Error(`no master key with id ${keyId}`);
  const iv = randomBytes(IV_LEN);
  const cipher = createCipheriv('aes-256-gcm', key, iv);
  const enc = Buffer.concat([cipher.update(JSON.stringify(secrets), 'utf8'), cipher.final()]);
  return Buffer.concat([Buffer.from([keyId]), iv, cipher.getAuthTag(), enc]);
}

export function keyIdOf(blob: Buffer): number {
  const id = blob[0];
  if (id === undefined) throw new Error('empty secrets blob');
  return id;
}

export function decryptSecrets(keys: KeyRing, blob: Buffer): ProjectSecrets {
  const keyId = keyIdOf(blob);
  const key = keys.get(keyId);
  if (!key) throw new Error(`secrets use master key id ${keyId}, which this control plane does not have`);
  const iv = blob.subarray(1, 1 + IV_LEN);
  const tag = blob.subarray(1 + IV_LEN, 1 + IV_LEN + TAG_LEN);
  const data = blob.subarray(1 + IV_LEN + TAG_LEN);
  const decipher = createDecipheriv('aes-256-gcm', key, iv);
  decipher.setAuthTag(tag);
  const plain = Buffer.concat([decipher.update(data), decipher.final()]).toString('utf8');
  return JSON.parse(plain) as ProjectSecrets;
}

export function safeEqual(a: string, b: string): boolean {
  const ha = createHmac('sha256', 'cmp').update(a).digest();
  const hb = createHmac('sha256', 'cmp').update(b).digest();
  return timingSafeEqual(ha, hb);
}
