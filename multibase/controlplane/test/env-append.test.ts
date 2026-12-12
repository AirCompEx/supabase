import { chmodSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
// @ts-expect-error plain .mjs script, no declarations
import { appendEnvPairs, writeEnvAtomic } from '../../scripts/env-keys.mjs';

const dirs: string[] = [];
afterEach(() => dirs.splice(0).forEach((d) => rmSync(d, { recursive: true, force: true })));
function envWith(content: string): string {
  const d = mkdtempSync(join(tmpdir(), 'mb-env-'));
  dirs.push(d);
  const p = join(d, '.env');
  writeFileSync(p, content);
  return p;
}
const pairs: [string, string][] = [['NEW_A', '1'], ['NEW_B', '2']];

describe('appendEnvPairs', () => {
  it('starts on a fresh line when the last line has no trailing newline (old code glued NEW_A onto it)', () => {
    const p = envWith('DB_PASSWORD=abc');
    appendEnvPairs(p, pairs);
    expect(readFileSync(p, 'utf8')).toBe('DB_PASSWORD=abc\nNEW_A=1\nNEW_B=2\n');
  });

  it('adds no blank line when the file ends with a newline, and keeps existing bytes', () => {
    const p = envWith('A=1\nB=2\n');
    appendEnvPairs(p, pairs);
    expect(readFileSync(p, 'utf8')).toBe('A=1\nB=2\nNEW_A=1\nNEW_B=2\n');
  });

  it('keeps CRLF files CRLF', () => {
    const p = envWith('A=1\r\nB=2');
    appendEnvPairs(p, pairs);
    expect(readFileSync(p, 'utf8')).toBe('A=1\r\nB=2\r\nNEW_A=1\r\nNEW_B=2\r\n');
  });

  it('does nothing for no pairs, and handles an empty file', () => {
    const p = envWith('A=1');
    appendEnvPairs(p, []);
    expect(readFileSync(p, 'utf8')).toBe('A=1');
    const e = envWith('');
    appendEnvPairs(e, pairs);
    expect(readFileSync(e, 'utf8')).toBe('NEW_A=1\nNEW_B=2\n');
  });
});

// C4
describe('writeEnvAtomic', () => {
  const dirOf = (p: string): string[] => readdirSync(join(p, '..'));

  it('replaces the content byte for byte (latin1, CRLF kept) and leaves no temp file behind', () => {
    const p = envWith('A=1\r\n');
    const text = 'A=1\r\nCAF\xe9=\xff\xfe\r\nB=2';
    writeEnvAtomic(p, text);
    expect(readFileSync(p).toString('latin1')).toBe(text);
    expect(dirOf(p)).toEqual(['.env']);
  });

  it('a failing final rename leaves the other files untouched and removes its temp file (the content is staged in the same directory)', () => {
    const p = envWith('KEEP=me\n');
    const target = join(p, '..', 'sub');
    mkdirSync(target); // renaming a file onto a directory fails
    expect(() => writeEnvAtomic(target, 'NEW=1')).toThrow();
    expect(readFileSync(p, 'utf8')).toBe('KEEP=me\n');
    expect(dirOf(p).sort()).toEqual(['.env', 'sub']); // no .tmp left
  });

  it('keeps the original permission bits (not on Windows, where only the read-only bit exists)', () => {
    const p = envWith('A=1\n');
    chmodSync(p, 0o600);
    writeEnvAtomic(p, 'A=2\n');
    expect(readFileSync(p, 'utf8')).toBe('A=2\n');
    if (process.platform !== 'win32') expect(statSync(p).mode & 0o777).toBe(0o600);
  });

  it('create: true makes a new file, and refuses to replace an existing one (as the former `wx` open did)', () => {
    const p = envWith('EXISTING=1\n');
    expect(() => writeEnvAtomic(p, 'NEW=1\n', { create: true })).toThrow();
    expect(readFileSync(p, 'utf8')).toBe('EXISTING=1\n');
    expect(dirOf(p)).toEqual(['.env']);
    const fresh = join(p, '..', '.env.fresh');
    writeEnvAtomic(fresh, 'NEW=1\n', { create: true });
    expect(readFileSync(fresh, 'utf8')).toBe('NEW=1\n');
    expect(dirOf(p).filter((n) => n.endsWith('.tmp'))).toEqual([]);
  });
});
