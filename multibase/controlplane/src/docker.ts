import { httpCall, parseJson, sleep } from './http.js';

export interface ContainerSpec {
  name: string;
  image: string;
  env: string[];
  labels: Record<string, string>;
  network: string;
  memoryBytes: number;
  cmd?: string[];
  // name:ip entries for the container's /etc/hosts ("host-gateway" is Docker's alias for the host)
  extraHosts?: string[];
  // a sub-directory of a named volume, mounted read-only
  volumeMounts?: { volume: string; subpath: string; target: string }[];
  // content the container loads from outside its definition (the functions router); part of the spec stamp, not of the container
  stampExtra?: string;
}

export interface ContainerSummary {
  name: string;
  project: string | undefined;
  running: boolean;
}

interface ListedContainer {
  Names: string[];
  Labels: Record<string, string>;
  State: string;
}

interface InspectedContainer {
  State: { Running: boolean };
}

// Minimal Docker Engine API client over the unix socket (the only socket user is this process).
export class Docker {
  constructor(private readonly socketPath: string) {}

  private call(method: string, path: string, body?: unknown) {
    return httpCall({ socketPath: this.socketPath, method, path, ...(body === undefined ? {} : { body }), timeoutMs: 60_000 });
  }

  async ensureImage(image: string): Promise<void> {
    if ((await this.call('GET', `/images/${encodeURIComponent(image)}/json`)).status === 200) return;
    const colon = image.lastIndexOf(':');
    const slash = image.lastIndexOf('/');
    const [repo, tag] = colon > slash ? [image.slice(0, colon), image.slice(colon + 1)] : [image, 'latest'];
    const res = await httpCall({
      socketPath: this.socketPath,
      method: 'POST',
      path: `/images/create?fromImage=${encodeURIComponent(repo)}&tag=${encodeURIComponent(tag)}`,
      timeoutMs: 1_800_000, // a wall-clock limit for the whole pull (httpCall), not an inactivity one
    });
    if (res.status !== 200 || res.body.includes('"errorDetail"')) throw new Error(`pulling ${image} failed: ${res.body.slice(0, 200)}`);
  }

  async exists(name: string): Promise<boolean> {
    return (await this.call('GET', `/containers/${encodeURIComponent(name)}/json`)).status === 200;
  }

  // value of one label on a container, undefined when the container does not exist
  async labelOf(name: string, label: string): Promise<string | undefined> {
    const res = await this.call('GET', `/containers/${encodeURIComponent(name)}/json`);
    if (res.status !== 200) return undefined;
    return (parseJson(res.body) as { Config: { Labels: Record<string, string> | null } }).Config.Labels?.[label] ?? '';
  }

  // The compose project this process runs in, read from its own container (the hostname is the container id unless overridden).
  // undefined outside compose, when the container cannot be inspected, or without a hostname.
  async ownComposeProject(hostname: string | undefined = process.env['HOSTNAME']): Promise<string | undefined> {
    if (!hostname) return undefined;
    const res = await this.call('GET', `/containers/${encodeURIComponent(hostname)}/json`);
    if (res.status !== 200) return undefined;
    const labels = (parseJson(res.body) as { Config?: { Labels?: Record<string, string> | null } } | undefined)?.Config?.Labels;
    return labels?.['com.docker.compose.project'] || undefined;
  }

  async isRunning(name: string): Promise<boolean> {
    const res = await this.call('GET', `/containers/${encodeURIComponent(name)}/json`);
    if (res.status !== 200) return false;
    return (parseJson(res.body) as InspectedContainer).State.Running;
  }

  async create(spec: ContainerSpec): Promise<void> {
    const res = await this.call('POST', `/containers/create?name=${encodeURIComponent(spec.name)}`, {
      Image: spec.image,
      Env: spec.env,
      ...(spec.cmd ? { Cmd: spec.cmd } : {}),
      Labels: spec.labels,
      HostConfig: {
        ...(spec.extraHosts ? { ExtraHosts: spec.extraHosts } : {}),
        ...(spec.volumeMounts
          ? { Mounts: spec.volumeMounts.map((m) => ({ Type: 'volume', Source: m.volume, Target: m.target, ReadOnly: true, VolumeOptions: { Subpath: m.subpath } })) }
          : {}),
        NetworkMode: spec.network,
        Memory: spec.memoryBytes,
        MemorySwap: spec.memoryBytes,
        RestartPolicy: { Name: 'unless-stopped' },
        LogConfig: { Type: 'json-file', Config: { 'max-size': '10m', 'max-file': '3' } },
        SecurityOpt: ['no-new-privileges:true'],
        CapDrop: ['ALL'],
      },
      NetworkingConfig: { EndpointsConfig: { [spec.network]: { Aliases: [spec.name] } } },
    });
    if (res.status !== 201) throw new Error(`creating container ${spec.name} failed (${res.status}): ${res.body.slice(0, 300)}`);
  }

  async start(name: string): Promise<void> {
    const res = await this.call('POST', `/containers/${encodeURIComponent(name)}/start`);
    if (res.status !== 204 && res.status !== 304) throw new Error(`starting ${name} failed (${res.status}): ${res.body.slice(0, 300)}`);
  }

  async stop(name: string): Promise<void> {
    const res = await this.call('POST', `/containers/${encodeURIComponent(name)}/stop?t=10`);
    if (![204, 304, 404].includes(res.status)) throw new Error(`stopping ${name} failed (${res.status}): ${res.body.slice(0, 300)}`);
  }

  async remove(name: string): Promise<void> {
    const res = await this.call('DELETE', `/containers/${encodeURIComponent(name)}?force=true&v=true`);
    if (![204, 404].includes(res.status)) throw new Error(`removing ${name} failed (${res.status}): ${res.body.slice(0, 300)}`);
  }

  async listProjectContainers(): Promise<ContainerSummary[]> {
    const filters = encodeURIComponent(JSON.stringify({ label: ['multibase.project'] }));
    const res = await this.call('GET', `/containers/json?all=true&filters=${filters}`);
    if (res.status !== 200) throw new Error(`listing containers failed (${res.status})`);
    return (parseJson(res.body) as ListedContainer[]).map((c) => ({
      name: (c.Names[0] ?? '').replace(/^\//, ''),
      project: c.Labels['multibase.project'],
      running: c.State === 'running',
    }));
  }

  // Runs a command in a container and returns its exit code (output is not needed by any caller).
  async execExitCode(name: string, cmd: string[], timeoutMs = 10_000): Promise<number> {
    const created = await this.call('POST', `/containers/${encodeURIComponent(name)}/exec`, { Cmd: cmd, AttachStdout: false, AttachStderr: false });
    if (created.status !== 201) throw new Error(`exec in ${name} failed (${created.status}): ${created.body.slice(0, 200)}`);
    const id = (parseJson(created.body) as { Id: string }).Id;
    const started = await this.call('POST', `/exec/${id}/start`, { Detach: true });
    if (started.status !== 200) throw new Error(`exec start in ${name} failed (${started.status})`);
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      const info = parseJson((await this.call('GET', `/exec/${id}/json`)).body) as { Running: boolean; ExitCode: number | null };
      if (!info.Running && info.ExitCode !== null) return info.ExitCode;
      await sleep(100);
    }
    throw new Error(`exec in ${name} timed out`);
  }
}
