import { afterEach, describe, expect, it, vi } from 'vitest';
import { loadConfig } from '../src/config.js';
import { INSTALL_LABEL, SPEC_LABEL } from '../src/containers.js';
import { newProjectSecrets } from '../src/crypto.js';
import { Docker } from '../src/docker.js';
import { Provisioner } from '../src/provision.js';
import type { ProjectRow } from '../src/registry.js';
import { selectProjectContainers, networkMembers, parsePs, PS_FORMAT } from '../../scripts/teardown-select.mjs';

const ref = 'abcdefghij';
const secrets = newProjectSecrets();
const cfg = loadConfig({ MULTIBASE_MASTER_KEY: Buffer.alloc(32).toString('base64'), DB_SUPERUSER_PASSWORD: 'x', PGBOUNCER_PASSWORD: 'x', MULTIBASE_CP_PASSWORD: 'x', CONTROLPLANE_TOKEN: 'tok', STORAGE_ADMIN_KEY: 'k' });

describe('project containers carry the installation label', () => {
  function run(installId: string | undefined, existingStamp?: string) {
    const created: { name: string; labels: Record<string, string> }[] = [];
    const docker = {
      ensureImage: async () => undefined,
      labelOf: async () => existingStamp,
      remove: async () => undefined,
      exists: async () => false,
      create: async (spec: { name: string; labels: Record<string, string> }) => void created.push(spec),
      start: async () => undefined,
    };
    const p = new Provisioner({ cfg, docker, ...(installId === undefined ? {} : { installId }) } as never);
    return { created, go: () => p.ensureContainers({ ref, functions: 'off' } as ProjectRow, secrets) };
  }

  it('auth and rest get multibase.install=<compose project> next to multibase.project', async () => {
    const t = run('multibase');
    await t.go();
    expect(t.created.map((c) => c.name)).toEqual([`auth-${ref}`, `rest-${ref}`]);
    for (const c of t.created) {
      expect(c.labels[INSTALL_LABEL]).toBe('multibase');
      expect(c.labels['multibase.project']).toBe(ref);
      expect(c.labels[SPEC_LABEL]).toMatch(/^[0-9a-f]{16}$/);
    }
  });

  it('is not part of the spec stamp: adding it does not recreate the running containers of an existing install', async () => {
    const withLabel = run('multibase');
    const without = run(undefined);
    await withLabel.go();
    await without.go();
    expect(withLabel.created.map((c) => c.labels[SPEC_LABEL])).toEqual(without.created.map((c) => c.labels[SPEC_LABEL]));
    for (const c of without.created) expect(INSTALL_LABEL in c.labels).toBe(false); // unknown installation: no label rather than a wrong one
  });
});

describe('Docker.ownComposeProject: the compose project this process runs in', () => {
  afterEach(() => vi.restoreAllMocks());
  const labelled = (labels: Record<string, string> | null, status = 200) => {
    const d = new Docker('/nonexistent.sock') as unknown as { call: unknown } & Docker;
    d.call = async () => ({ status, body: JSON.stringify({ Config: { Labels: labels } }) });
    return d;
  };
  it('reads com.docker.compose.project from its own container', async () => {
    expect(await labelled({ 'com.docker.compose.project': 'multibase' }).ownComposeProject('abc123')).toBe('multibase');
  });
  it('is undefined outside compose, for an unknown container, and without a hostname', async () => {
    expect(await labelled({}).ownComposeProject('abc123')).toBeUndefined();
    expect(await labelled(null).ownComposeProject('abc123')).toBeUndefined();
    expect(await labelled({ 'com.docker.compose.project': 'x' }, 404).ownComposeProject('abc123')).toBeUndefined();
    expect(await labelled({ 'com.docker.compose.project': 'x' }).ownComposeProject(undefined)).toBeUndefined();
  });
});

describe('scripts/teardown.mjs selection: this installation only', () => {
  const full = (short: string) => short.padEnd(64, '0');
  // docker ps output: a labelled own container, a labelled FOREIGN one (another installation), two unlabelled legacy ones (one on this
  // stack's apps network, one not), a stray with the label but a wrong name
  const ps = [
    `aaaaaaaaaaaa\tauth-aaaaaaaaaa\taaaaaaaaaa\tmultibase`,
    `bbbbbbbbbbbb\tauth-bbbbbbbbbb\tbbbbbbbbbb\tother-install`,
    `cccccccccccc\trest-cccccccccc\tcccccccccc\t`,
    `dddddddddddd\trest-dddddddddd\tdddddddddd\t`,
    `eeeeeeeeeeee\tmyapp\teeeeeeeeee\tmultibase`,
    `ffffffffffff\tfunctions-ffffffffff\tgggggggggg\tmultibase`,
  ].join('\n');
  const apps = JSON.stringify({ [full('aaaaaaaaaaaa')]: { Name: 'auth-aaaaaaaaaa' }, [full('cccccccccccc')]: { Name: 'rest-cccccccccc' }, [full('999999999999')]: { Name: 'multibase-db-1' } });

  it('removes own-labelled and unlabelled-but-on-this-network containers; skips the foreign install, the off-network legacy one and name mismatches', () => {
    const { remove, skipped } = selectProjectContainers(parsePs(ps), 'multibase', networkMembers(apps));
    expect(remove.map((c) => c.name)).toEqual(['auth-aaaaaaaaaa', 'rest-cccccccccc']);
    const why = Object.fromEntries(skipped.map((c) => [c.name, c.reason]));
    expect(Object.keys(why).sort()).toEqual(['auth-bbbbbbbbbb', 'functions-ffffffffff', 'myapp', 'rest-dddddddddd']);
    expect(why['auth-bbbbbbbbbb']).toMatch(/another installation \(multibase\.install=other-install\)/);
    expect(why['rest-dddddddddd']).toMatch(/not attached to this installation's multibase-apps network/);
    expect(why['myapp']).toMatch(/name is not/);
  });

  it('a STOPPED unlabelled container (a paused project) is not in the network member list: it is matched by the network it is configured on', () => {
    const rows = [
      { ...parsePs(`gggggggggggg\tauth-gggggggggg\tgggggggggg\t`)[0]!, networks: ['multibase-apps'] }, // paused, made before the label existed
      { ...parsePs(`hhhhhhhhhhhh\tauth-hhhhhhhhhh\thhhhhhhhhh\t`)[0]!, networks: ['somebody-elses-net'] }, // another installation's, stopped
      { ...parsePs(`iiiiiiiiiiii\tauth-iiiiiiiiii\tiiiiiiiiii\t`)[0]!, networks: [] },
    ];
    const { remove, skipped } = selectProjectContainers(rows, 'multibase', networkMembers(apps, ['multibase-apps']));
    expect(remove.map((c) => c.name)).toEqual(['auth-gggggggggg']);
    expect(skipped.map((c) => c.name)).toEqual(['auth-hhhhhhhhhh', 'auth-iiiiiiiiii']);
  });

  it('a foreign container is never selected, whatever its name, even when it sits on this network', () => {
    const onThisNet = JSON.stringify({ [full('bbbbbbbbbbbb')]: { Name: 'auth-bbbbbbbbbb' } });
    const { remove } = selectProjectContainers(parsePs(ps), 'multibase', networkMembers(onThisNet));
    expect(remove.map((c) => c.name)).not.toContain('auth-bbbbbbbbbb');
  });

  it('with no apps network (stack already down) an unlabelled container is foreign, a labelled own one still goes', () => {
    const { remove } = selectProjectContainers(parsePs(ps), 'multibase', networkMembers('null'));
    expect(remove.map((c) => c.name)).toEqual(['auth-aaaaaaaaaa']);
  });

  it('another installation running the same listing selects only its own', () => {
    expect(selectProjectContainers(parsePs(ps), 'other-install', networkMembers('null')).remove.map((c) => c.name)).toEqual(['auth-bbbbbbbbbb']);
  });

  it('an empty listing selects nothing, and the ps format asks for both labels', () => {
    expect(selectProjectContainers(parsePs(''), 'multibase', networkMembers('')).remove).toEqual([]);
    expect(PS_FORMAT).toContain('multibase.install');
    expect(PS_FORMAT).toContain('multibase.project');
  });
});
