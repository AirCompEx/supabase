import { describe, expect, it, vi } from 'vitest';
// @ts-expect-error plain .mjs script, no declarations
import { hashPassword } from '../../scripts/caddy-hash.mjs';

describe('scripts/caddy-hash.mjs: the dashboard password never reaches argv', () => {
  it('sends the password on stdin and nothing of it in the command line', () => {
    const spawn = vi.fn(() => ({ status: 0, stdout: '$2a$14$abcdefghijklmnopqrstuv\n' }));
    const pw = 'throwaway-Pw-123';
    expect(hashPassword(pw, { spawn })).toBe('$2a$14$abcdefghijklmnopqrstuv');
    const [cmd, args, opts] = spawn.mock.calls[0] as unknown as [string, string[], { input: string }];
    expect(cmd).toBe('docker');
    expect(args.join(' ')).not.toContain(pw);
    expect(args).not.toContain('--plaintext'); // old code: ['caddy','hash-password','--plaintext', <password>]
    expect(args).toContain('-i'); // docker must keep stdin open for the child
    expect(opts.input).toBe(`${pw}\n`);
  });

  it('returns undefined when docker fails or the output is not a bcrypt hash', () => {
    expect(hashPassword('x', { spawn: () => ({ status: 1, stdout: '' }) })).toBeUndefined();
    expect(hashPassword('x', { spawn: () => ({ status: 0, stdout: 'oops' }) })).toBeUndefined();
  });
});
