// Which containers scripts/teardown.mjs may remove: the ones of THIS installation only. Pure, so a test can feed it docker's output.
//
// Per-project containers carry the label multibase.project=<ref> (every installation on the daemon has them) and, since the install
// label was added, multibase.install=<compose project name of the installation that created them> (containers.ts / provision.ts).
// A container is removed when
//   - its name is <auth|rest|functions>-<ref> and ends with its own project label (a stray container with only the label is skipped), AND
//   - it carries multibase.install equal to this installation, or, when made before that label existed (no label at all), it is
//     attached to this installation's multibase-apps network: listed as a member of it (running), or, for a stopped one (a paused
//     project; a stopped container is not in the network's member list), configured on it (its NetworkSettings.Networks key).
// A container with another install label is never removed.

export const NAME_RE = /^(auth|rest|functions)-[a-z]{10}$/;

// `docker ps -a --format` line: ID \t Names \t multibase.project \t multibase.install ("" when the label is absent)
export const PS_FORMAT = '{{.ID}}\t{{.Names}}\t{{.Label "multibase.project"}}\t{{.Label "multibase.install"}}';

export function parsePs(stdout) {
  return stdout
    .trim()
    .split('\n')
    .filter(Boolean)
    .map((line) => {
      const [id = '', name = '', ref = '', install = ''] = line.split('\t');
      return { id, name, ref, install };
    });
}

// `docker network inspect <net> --format '{{json .Containers}}'` -> { <full id>: { Name, ... } }.
// `networkNames`: the names of this installation's apps network(s), matched against a container's configured networks.
export function networkMembers(inspectJson, networkNames = []) {
  const containers = JSON.parse(inspectJson || 'null') ?? {};
  return {
    ids: new Set(Object.keys(containers)),
    names: new Set(Object.values(containers).map((c) => c?.Name).filter(Boolean)),
    networkNames: new Set(networkNames),
  };
}

// docker ps prints the short id, the network lists full ids; names are unique on a daemon.
// c.networks: names of the networks the container is configured on (docker inspect), filled for unlabelled containers only.
const onNetwork = (c, members) =>
  members.names.has(c.name) ||
  (c.id.length >= 12 && [...members.ids].some((id) => id.startsWith(c.id))) ||
  (c.networks ?? []).some((n) => members.networkNames.has(n));

// rows: parsePs(...); installId: this installation's compose project name; members: networkMembers(...) of its multibase-apps network
// (empty sets when the network does not exist, which then makes every unlabelled container foreign)
export function selectProjectContainers(rows, installId, members) {
  const remove = [];
  const skipped = [];
  for (const c of rows) {
    if (!NAME_RE.test(c.name) || !c.name.endsWith(`-${c.ref}`)) {
      skipped.push({ ...c, reason: 'labelled multibase.project but its name is not <auth|rest|functions>-<ref>' });
    } else if (c.install !== '') {
      if (c.install === installId) remove.push(c);
      else skipped.push({ ...c, reason: `belongs to another installation (multibase.install=${c.install})` });
    } else if (onNetwork(c, members)) {
      remove.push(c);
    } else {
      skipped.push({ ...c, reason: "no multibase.install label and not attached to this installation's multibase-apps network" });
    }
  }
  return { remove, skipped };
}
