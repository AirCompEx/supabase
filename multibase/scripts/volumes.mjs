// What a backup consists of, and the docker calls backup.mjs, restore.mjs and restore-drill.mjs share.
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { closeSync, openSync, readSync } from 'node:fs';

// the compose volumes that hold state; caddy-data and caddy-admin are rebuilt at start
export const VOLUMES = ['db-data', 'db-config', 'storage-data', 'functions-data', 'studio-snippets'];

export const MANIFEST = 'manifest.json';
export const archiveName = (volume) => `${volume}.tar`;

export function docker(args, opts = {}) {
  const r = spawnSync('docker', args, { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024, ...opts });
  if (r.error) throw r.error;
  return { code: r.status, out: (r.stdout ?? '').trim(), err: (r.stderr ?? '').trim() };
}

export function must(args, opts) {
  const r = docker(args, opts);
  // the arguments name containers, volumes and files only: secrets travel in the environment, never here
  if (r.code !== 0) throw new Error(`docker ${args.slice(0, 3).join(' ')} failed: ${r.err.slice(-400)}`);
  return r.out;
}

// GNU tar with extended attributes: Storage's file backend keeps each object's content type and cache control in them, which a
// busybox tar or `docker cp` silently drops. The control plane image (Debian) has it and is always built where the stack runs.
export const TAR_FLAGS = ['--xattrs', '--xattrs-include=*', '--numeric-owner'];

export function sha256File(path) {
  const hash = createHash('sha256');
  const buf = Buffer.alloc(1 << 20);
  const fd = openSync(path, 'r');
  try {
    for (let n; (n = readSync(fd, buf, 0, buf.length, null)) > 0; ) hash.update(buf.subarray(0, n));
  } finally {
    closeSync(fd);
  }
  return hash.digest('hex');
}
