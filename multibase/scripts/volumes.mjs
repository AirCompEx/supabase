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

// The volumes whose files the drill compares one by one: function sources and Storage objects (the database has its own checks).
export const INVENTORIED = ['functions-data', 'storage-data'];

// Every file, directory and link below argv[1] as relative path -> content sha256 ('dir', 'link:<target>'). Run by node inside a
// container that mounts the volume read-only: at backup time on the stopped volume, and again on the restored copy.
export const INVENTORY_SCRIPT = `
const fs = require('fs'), crypto = require('crypto');
const found = {};
const buf = Buffer.alloc(1 << 20);
const walk = (dir, rel) => {
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const path = dir + '/' + e.name, name = rel + e.name;
    if (e.isDirectory()) { found[name + '/'] = 'dir'; walk(path, name + '/'); continue; }
    if (e.isSymbolicLink()) { found[name] = 'link:' + fs.readlinkSync(path); continue; }
    if (!e.isFile()) { found[name] = 'special'; continue; }
    const hash = crypto.createHash('sha256'), fd = fs.openSync(path, 'r');
    for (let n; (n = fs.readSync(fd, buf, 0, buf.length, null)) > 0; ) hash.update(buf.subarray(0, n));
    fs.closeSync(fd);
    found[name] = hash.digest('hex');
  }
};
walk(process.argv[1], '');
process.stdout.write(JSON.stringify(found));
`;

export const inventory = (image, volume) =>
  JSON.parse(must(['run', '--rm', '--network', 'none', '-v', `${volume}:/v:ro`, '--entrypoint', 'node', image, '-e', INVENTORY_SCRIPT, '/v']));

// what differs between the inventory recorded at backup time and the one found now, one line each
export function inventoryDiff(recorded, found) {
  const lines = [];
  for (const [path, sum] of Object.entries(recorded)) {
    if (!Object.hasOwn(found, path)) lines.push(`missing: ${path}`);
    else if (found[path] !== sum) lines.push(`changed: ${path}`);
  }
  for (const path of Object.keys(found)) if (!Object.hasOwn(recorded, path)) lines.push(`not in the backup: ${path}`);
  return lines;
}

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
