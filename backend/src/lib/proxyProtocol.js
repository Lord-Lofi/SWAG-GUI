// PROXY protocol support for a SWAG that sits behind a TCP passthrough
// (for example nginx's stream module on a cloud relay, or HAProxy). The
// relay forwards the encrypted connection unchanged and puts a short PROXY
// header in front of it with the visitor's real address. Such a SWAG needs,
// in every server block that listens on 443:
//
//   listen 443 ssl proxy_protocol;            (and the [::]:443 line)
//   set_real_ip_from <the relay's address>;   (one line per trusted range)
//   real_ip_header proxy_protocol;
//
// Without proxy_protocol, connections through the relay fail. Without the
// real-IP lines, every visitor looks like the relay, so logs, allow lists
// and tools like CrowdSec or fail2ban see one address for everyone.
//
// An instance opts in with SWAG_<ID>_PROXY_PROTOCOL_FROM (see instances.js).
// The trusted ranges live only in the GUI's .env, never in the repository.

// One IPv4 or IPv6 address, optionally with a prefix length. Strict, so a
// value can never add nginx directives.
const IPV4 = /^(25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)(\.(25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)){3}(\/(3[0-2]|[12]?\d))?$/;
const IPV6 = /^[0-9a-f:]{2,39}(\/(12[0-8]|1[01]\d|[1-9]?\d))?$/i;
const MAX_RANGES = 8;

// "a.b.c.0/24, fd00::/64" -> ['a.b.c.0/24', 'fd00::/64']. Throws with a
// message naming the bad entry.
export function parseTrusted(value) {
  const list = String(value ?? '')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
  if (list.length === 0) throw new Error('no address or range given');
  if (list.length > MAX_RANGES) throw new Error(`at most ${MAX_RANGES} addresses or ranges`);
  for (const entry of list) {
    const v6 = entry.includes(':');
    if (v6 ? !IPV6.test(entry) || (entry.match(/::/g) ?? []).length > 1 : !IPV4.test(entry)) {
      throw new Error(`"${entry.slice(0, 50)}" is not an IPv4 or IPv6 address or range`);
    }
  }
  return list;
}

// The lines a server block needs, at a given indentation
export function realIpLines(trusted, indent = '    ') {
  return [
    `${indent}# Behind a TCP passthrough: the visitor's real address comes from the PROXY header`,
    ...trusted.map((t) => `${indent}set_real_ip_from ${t};`),
    `${indent}real_ip_header proxy_protocol;`,
  ];
}

const LISTEN_443 = /^(\s*)listen\s+([^;]*?\b443\b[^;]*?)\s*;/;
const isComment = (line) => /^\s*#/.test(line);
const stripComment = (line) => line.replace(/#.*$/, '');

// Splits nginx text into server blocks: [{ start, end }] as line indexes
// (start = the "server {" line, end = its closing "}" line). Comments and
// quoted strings with braces aren't expected in SWAG's configs; braces in
// comments are ignored.
export function serverBlocks(lines) {
  const blocks = [];
  const stack = [];
  lines.forEach((raw, i) => {
    const line = stripComment(raw);
    for (const ch of line.matchAll(/(?<![\w-])server\s*\{|\{|\}/g)) {
      if (ch[0] === '}') {
        const open = stack.pop();
        if (open && open.server) blocks.push({ start: open.line, end: i });
      } else {
        stack.push({ line: i, server: ch[0] !== '{' });
      }
    }
  });
  return blocks.sort((a, b) => a.start - b.start);
}

// Adds what's missing: proxy_protocol on every active 443 listen line that
// isn't a quic (HTTP/3) one, and the real-IP lines after the last listen line
// of every server block that listens on 443 and has no real_ip_header yet.
// Already-correct files come back unchanged.
export function apply(content, trusted) {
  const lines = content.split('\n');
  const inserts = [];
  for (const { start, end } of serverBlocks(lines)) {
    let lastListen = -1;
    let hasRealIp = false;
    for (let i = start + 1; i < end; i++) {
      if (isComment(lines[i])) continue;
      const m = lines[i].match(LISTEN_443);
      if (m && !/\bquic\b/.test(m[2])) {
        if (!/\bproxy_protocol\b/.test(m[2])) {
          lines[i] = lines[i].replace(LISTEN_443, (_all, indent, params) => `${indent}listen ${params} proxy_protocol;`);
        }
        lastListen = i;
      }
      if (/^\s*real_ip_header\s/.test(lines[i])) hasRealIp = true;
    }
    if (lastListen >= 0 && !hasRealIp) {
      const indent = lines[lastListen].match(/^\s*/)[0];
      inserts.push({ after: lastListen, lines: ['', ...realIpLines(trusted, indent)] });
    }
  }
  for (const { after, lines: add } of inserts.reverse()) lines.splice(after + 1, 0, ...add);
  return lines.join('\n');
}

// Checks a whole configuration, as printed by `nginx -T` (files are marked
// "# configuration file <path>:"). Returns, per problem, where it is:
//   missing  server blocks listening on 443 without proxy_protocol
//   noRealIp server blocks with proxy_protocol but no real_ip_header
//   quic     server blocks with an active HTTP/3 (quic) listen line, which
//            can't work through a TCP passthrough
//   ok       number of server blocks that are fine
export function check(nginxT) {
  const lines = nginxT.split('\n');
  const fileAt = [];
  let file = null;
  lines.forEach((line, i) => {
    const m = line.match(/^# configuration file (.+):\s*$/);
    if (m) file = m[1];
    fileAt[i] = file;
  });

  const result = { missing: [], noRealIp: [], quic: [], ok: 0 };
  for (const { start, end } of serverBlocks(lines)) {
    let listens443 = false;
    let allProxy = true;
    let quic = false;
    let realIp = false;
    let name = null;
    for (let i = start + 1; i < end; i++) {
      if (isComment(lines[i])) continue;
      const m = lines[i].match(LISTEN_443);
      if (m) {
        if (/\bquic\b/.test(m[2])) quic = true;
        else {
          listens443 = true;
          if (!/\bproxy_protocol\b/.test(m[2])) allProxy = false;
        }
      }
      if (/^\s*real_ip_header\s+proxy_protocol\s*;/.test(lines[i])) realIp = true;
      const sn = lines[i].match(/^\s*server_name\s+([^;]+);/);
      if (sn && !name) name = sn[1].trim().split(/\s+/)[0];
    }
    if (!listens443 && !quic) continue;
    const where = { file: fileAt[start], server: name ?? '(no server_name)' };
    let fine = true;
    if (listens443 && !allProxy) { result.missing.push(where); fine = false; }
    if (listens443 && allProxy && !realIp) { result.noRealIp.push(where); fine = false; }
    if (quic) { result.quic.push(where); fine = false; }
    if (fine) result.ok++;
  }
  return result;
}
