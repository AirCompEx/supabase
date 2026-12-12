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

// Two layouts, told apart by the first byte (key ids start at 1, so 0 is free to mean "versioned"):
//   v2 (current): 0x00 | key id (1) | iv (12) | GCM tag (16) | ciphertext, with associated data "multibase-secrets/v2\0" + project ref,
//                 so a blob copied into another project's row fails authentication instead of handing out the first project's secrets.
//   v1 (legacy):  key id (1) | iv (12) | GCM tag (16) | ciphertext, no associated data. Still readable only to be re-sealed as v2 by the
//                 startup migration (Registry.migrateSecrets); the registry refuses it once that has run.
const V2_MARK = 0;
const aad = (ref: string): Buffer => Buffer.from(`multibase-secrets/v2\0${ref}`, 'utf8');

function seal(key: Buffer, header: Buffer, secrets: ProjectSecrets, associated?: Buffer): Buffer {
  const iv = randomBytes(IV_LEN);
  const cipher = createCipheriv('aes-256-gcm', key, iv);
  if (associated) cipher.setAAD(associated);
  const enc = Buffer.concat([cipher.update(JSON.stringify(secrets), 'utf8'), cipher.final()]);
  return Buffer.concat([header, iv, cipher.getAuthTag(), enc]);
}

export function encryptSecrets(keys: KeyRing, keyId: number, ref: string, secrets: ProjectSecrets): Buffer {
  const key = keys.get(keyId);
  if (!key || keyId < 1 || keyId > 255) throw new Error(`no master key with id ${keyId}`);
  return seal(key, Buffer.from([V2_MARK, keyId]), secrets, aad(ref));
}

// The pre-v2 layout, kept only so tests (and a rollback drill) can produce what the 3 live projects were sealed with.
export function encryptSecretsLegacy(keys: KeyRing, keyId: number, secrets: ProjectSecrets): Buffer {
  const key = keys.get(keyId);
  if (!key || keyId < 1 || keyId > 255) throw new Error(`no master key with id ${keyId}`);
  return seal(key, Buffer.from([keyId]), secrets);
}

export function isLegacyBlob(blob: Buffer): boolean {
  return blob[0] !== V2_MARK;
}

export function keyIdOf(blob: Buffer): number {
  const id = isLegacyBlob(blob) ? blob[0] : blob[1];
  if (id === undefined) throw new Error('empty secrets blob');
  return id;
}

export function decryptSecrets(keys: KeyRing, ref: string, blob: Buffer, opts: { allowLegacy?: boolean } = {}): ProjectSecrets {
  const legacy = isLegacyBlob(blob);
  if (legacy && !(opts.allowLegacy ?? true)) throw new Error(`secrets of ${ref} are in the pre-v2 format (no project binding); refusing to read them`);
  const keyId = keyIdOf(blob);
  const key = keys.get(keyId);
  if (!key) throw new Error(`secrets use master key id ${keyId}, which this control plane does not have`);
  const start = legacy ? 1 : 2;
  const iv = blob.subarray(start, start + IV_LEN);
  const tag = blob.subarray(start + IV_LEN, start + IV_LEN + TAG_LEN);
  const data = blob.subarray(start + IV_LEN + TAG_LEN);
  const decipher = createDecipheriv('aes-256-gcm', key, iv);
  if (!legacy) decipher.setAAD(aad(ref));
  decipher.setAuthTag(tag);
  const plain = Buffer.concat([decipher.update(data), decipher.final()]).toString('utf8');
  return JSON.parse(plain) as ProjectSecrets;
}

export function safeEqual(a: string, b: string): boolean {
  const ha = createHmac('sha256', 'cmp').update(a).digest();
  const hb = createHmac('sha256', 'cmp').update(b).digest();
  return timingSafeEqual(ha, hb);
}
