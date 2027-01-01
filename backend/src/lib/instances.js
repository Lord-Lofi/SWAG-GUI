// The SWAG instances this GUI manages, read from environment variables.
// No names, paths or hosts are built in.
//
//   SWAG_INSTANCES=external,internal       ids, in the order they're shown
//   SWAG_<ID>_CONTAINER=swag-external      the SWAG container's name
//   SWAG_<ID>_CONFS_PATH=/mnt/...          its proxy-confs folder, as mounted
//   SWAG_<ID>_LABEL=Plex (external)        optional display name
//   SWAG_<ID>_PROXY_PROTOCOL_FROM=a.b.c.0/24
//                                          optional: this SWAG sits behind a
//                                          TCP passthrough that sends the
//                                          PROXY protocol, from these
//                                          addresses/ranges (comma-separated).
//                                          Every config the GUI writes for it
//                                          gets proxy_protocol and the
//                                          real-IP lines (see proxyProtocol.js)
//
// <ID> is the id in capitals, with "-" as "_" (id "home-lab" uses
// SWAG_HOME_LAB_CONTAINER). Without SWAG_INSTANCES, the ids are
// "external,internal", which matches the variables earlier versions used.
//
// Every SWAG listed here must run on the same Docker host as this GUI: its
// proxy-confs folder is mounted into this container, and nginx -t runs
// through the local socket proxy.

import { parseTrusted } from './proxyProtocol.js';

const ID = /^[a-z0-9](?:[a-z0-9-]{0,30}[a-z0-9])?$/;
const MAX_INSTANCES = 16;
export const DEFAULT_IDS = 'external,internal';

function envKey(id, field) {
  return `SWAG_${id.toUpperCase().replace(/-/g, '_')}_${field}`;
}

// Returns { list: [{ id, label, container, confsPath, proxyProtocolFrom? }],
// problems: [text] }.
// Problems are reported, not thrown, so one bad entry doesn't stop the GUI.
export function fromEnv(env = process.env) {
  const problems = [];
  const ids = [];
  for (const raw of (env.SWAG_INSTANCES ?? DEFAULT_IDS).split(',')) {
    const id = raw.trim().toLowerCase();
    if (id === '') continue;
    if (!ID.test(id)) {
      problems.push(`SWAG_INSTANCES: "${id.slice(0, 40)}" is not a valid id (lowercase letters, digits and dashes)`);
      continue;
    }
    if (ids.includes(id)) {
      problems.push(`SWAG_INSTANCES: "${id}" is listed twice`);
      continue;
    }
    ids.push(id);
  }
  if (ids.length > MAX_INSTANCES) {
    problems.push(`SWAG_INSTANCES: at most ${MAX_INSTANCES} instances`);
    ids.length = MAX_INSTANCES;
  }

  const list = ids.map((id) => ({
    id,
    label: env[envKey(id, 'LABEL')]?.trim() || `swag-${id}`,
    container: env[envKey(id, 'CONTAINER')]?.trim() || undefined,
    confsPath: env[envKey(id, 'CONFS_PATH')]?.trim() || undefined,
  }));
  for (const inst of list) {
    const key = envKey(inst.id, 'PROXY_PROTOCOL_FROM');
    const raw = env[key]?.trim();
    if (!raw) continue;
    try {
      inst.proxyProtocolFrom = parseTrusted(raw);
    } catch (err) {
      // Writing plain configs for a SWAG behind a relay would break its sites,
      // so an invalid value blocks changes to this instance until it's fixed
      inst.proxyProtocolError = `${key}: ${err.message}`;
      problems.push(inst.proxyProtocolError);
    }
  }
  for (const inst of list) {
    if (!inst.container) problems.push(`${envKey(inst.id, 'CONTAINER')} is not set`);
    if (!inst.confsPath) problems.push(`${envKey(inst.id, 'CONFS_PATH')} is not set`);
  }
  return { list, problems };
}
