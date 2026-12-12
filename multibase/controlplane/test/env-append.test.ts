import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
// @ts-expect-error plain .mjs script, no declarations
import { appendEnvPairs } from '../../scripts/env-keys.mjs';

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
