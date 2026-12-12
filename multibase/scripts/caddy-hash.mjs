// bcrypt-hashes the dashboard password with Caddy's own tool. The password goes to the child's stdin, never into its argument list:
// argv is world-readable (`ps`, /proc/<pid>/cmdline, `docker top`, shell and audit logs), stdin is not.
// `caddy hash-password` with no --plaintext reads one line from stdin when it is not a terminal (verified on caddy:2.11.9: the hash
// authenticates the password in a throwaway Caddy basic_auth, with and without the trailing newline).
import { spawnSync } from 'node:child_process';

export const CADDY_IMAGE = 'caddy:2.11.9'; // keep in sync with compose.yaml

// `spawn` is a parameter so a test can prove what is (not) passed in argv.
export function hashPassword(password, { image = CADDY_IMAGE, spawn = spawnSync } = {}) {
  const args = ['run', '-i', '--rm', image, 'caddy', 'hash-password'];
  const res = spawn('docker', args, { input: `${password}\n`, encoding: 'utf8' });
  const hash = (res.stdout ?? '').trim();
  if (res.status !== 0 || !hash.startsWith('$2')) return undefined;
  return hash;
}
