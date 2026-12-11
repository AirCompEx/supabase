import { readFileSync } from 'node:fs';

const IDENT = /^[a-z_][a-z0-9_]*$/;

// Identifiers are only ever built from fixed prefixes and a validated 10-letter ref, so a mismatch is a bug, not input.
export function ident(name: string): string {
  if (!IDENT.test(name)) throw new Error(`refusing to quote unexpected identifier ${JSON.stringify(name)}`);
  return `"${name}"`;
}

export function lit(value: string): string {
  return `'${value.replace(/'/g, "''")}'`;
}

export function readSqlStatements(file: URL): string[] {
  const text = readFileSync(file, 'utf8')
    .split('\n')
    .filter((l) => !l.trim().startsWith('--'))
    .join('\n');
  return text
    .split(/;\s*(?:\n|$)/)
    .map((s) => s.trim())
    .filter((s) => s.length > 0);
}

export const REF_RE = /^[a-z]{10}$/;
export const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
