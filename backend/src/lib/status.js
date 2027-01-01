// Health of one SWAG instance: which SWAG image it runs and how old it is,
// the nginx, PHP and OpenSSL versions inside it, whether HTTP/2 and HTTP/3
// are on, the certificate's domains, expiry and key type, the TLS key
// exchange groups, and (for a SWAG behind a PROXY-protocol relay) whether
// every server block accepts the PROXY header.
//
// nginx, PHP and certbot are only updated by pulling a newer SWAG image, so
// the image's age is the thing to watch: linuxserver.io rebuilds SWAG at
// least weekly, and security fixes arrive that way.
//
// Everything is read by running fixed commands inside the SWAG container
// and by reading the container's details through the socket proxy (the
// same access the GUI already uses for nginx -t). No value from the browser
// ever becomes part of a command.
import { X509Certificate } from 'node:crypto';
import * as proxyProtocol from './proxyProtocol.js';

// linuxserver.io rebuilds SWAG at least weekly. An image older than this
// means the container hasn't been updated for a while.
const IMAGE_WARN_DAYS = 30;

// Where SWAG keeps its certificate (a link to the current Let's Encrypt or
// ZeroSSL certificate)
export const CERT_PATH = '/config/keys/letsencrypt/fullchain.pem';
// SWAG's own renewal script, run by its daily cron job
export const RENEW_SCRIPT = '/app/le-renew.sh';

// Certbot renews when fewer than 30 days are left. Below this, renewals
// have probably been failing for a while.
const CERT_WARN_DAYS = 21;

// The SWAG image a container runs, from its details (docker inspect).
// linuxserver.io images carry their version and build date as labels.
export function parseImage(details, now = new Date()) {
  const labels = details?.Config?.Labels ?? {};
  const version = labels['org.opencontainers.image.version']
    ?? labels.build_version?.match(/version:-\s*(\S+)/)?.[1]
    ?? null;
  const builtRaw = labels['org.opencontainers.image.created']
    ?? labels.build_version?.match(/Build-date:-\s*(\S+)/)?.[1]
    ?? null;
  const built = builtRaw && !Number.isNaN(Date.parse(builtRaw)) ? new Date(builtRaw) : null;
  const ageDays = built ? Math.floor((now - built) / 86_400_000) : null;
  return {
    reference: details?.Config?.Image ?? null,
    version,
    built: built?.toISOString() ?? null,
    ageDays,
    state: ageDays === null ? 'unknown' : ageDays > IMAGE_WARN_DAYS ? 'old' : 'ok',
  };
}

export function parseNginxVersion(output) {
  return output.match(/nginx version: nginx\/(\d+\.\d+\.\d+)/)?.[1] ?? null;
}

export function parsePhpVersion(output) {
  return output.match(/^PHP (\d+\.\d+\.\d+)/m)?.[1] ?? null;
}

// Whether HTTP/2 and HTTP/3 are switched on anywhere, from `nginx -T`
// (which prints the full configuration, comments included)
export function parseProtocols(config) {
  const active = config
    .split('\n')
    .map((line) => line.replace(/#.*$/, ''))
    .join('\n');
  return {
    http2: /^\s*http2\s+on\s*;/m.test(active) || /^\s*listen\s[^;]*\bhttp2\b/m.test(active),
    http3: /^\s*http3\s+on\s*;/m.test(active) || /^\s*listen\s[^;]*\bquic\b/m.test(active),
  };
}

// The certificate's key, e.g. "ECDSA P-384" or "RSA 2048". In the 30 Dec
// 2026 joint statement (ODNI, ONCD, NSA, CISA, NIST), P-256, Ed25519 and other
// prime-field curves below P-384 are on an accelerated phase-out: NIST
// disallows them for new signatures after 2027. Those are flagged.
const CURVES = { prime256v1: 'P-256', secp384r1: 'P-384', secp521r1: 'P-521' };
export function describeKey(keyObject) {
  const type = keyObject?.asymmetricKeyType;
  const details = keyObject?.asymmetricKeyDetails ?? {};
  if (type === 'ec') {
    const curve = CURVES[details.namedCurve] ?? details.namedCurve ?? 'unknown curve';
    return { keyType: `ECDSA ${curve}`, keyState: curve === 'P-384' || curve === 'P-521' ? 'ok' : 'phase-out' };
  }
  if (type === 'rsa' || type === 'rsa-pss') {
    const bits = details.modulusLength ?? 0;
    return { keyType: `RSA ${bits}`, keyState: bits >= 2048 ? 'ok' : 'weak' };
  }
  if (type === 'ed25519') return { keyType: 'Ed25519', keyState: 'phase-out' };
  return { keyType: type ?? 'unknown', keyState: 'unknown' };
}

// Domains, issuer and expiry of the first certificate in a PEM chain
export function parseCertificate(pem, now = new Date()) {
  const first = pem.match(/-----BEGIN CERTIFICATE-----[\s\S]+?-----END CERTIFICATE-----/)?.[0];
  if (!first) return null;
  const cert = new X509Certificate(first);
  const expires = new Date(cert.validTo);
  const daysLeft = Math.floor((expires - now) / 86_400_000);
  const domains = (cert.subjectAltName ?? '')
    .split(',')
    .map((s) => s.trim())
    .filter((s) => s.startsWith('DNS:'))
    .map((s) => s.slice(4));
  const issuer = cert.issuer.match(/(?:^|\n)O=([^\n]+)/)?.[1] ?? cert.issuer.match(/CN=([^\n]+)/)?.[1] ?? null;
  return {
    domains,
    issuer,
    ...describeKey(cert.publicKey),
    expires: expires.toISOString(),
    daysLeft,
    state: daysLeft < 0 ? 'expired' : daysLeft < CERT_WARN_DAYS ? 'warning' : 'ok',
  };
}

export function parseOpenSslVersion(output) {
  const version = output.match(/OpenSSL (\d+)\.(\d+)\.(\d+)/);
  if (!version) return null;
  const [major, minor] = [Number(version[1]), Number(version[2])];
  // OpenSSL 3.5 added the hybrid post-quantum key exchanges (X25519MLKEM768 …)
  return { version: `${version[1]}.${version[2]}.${version[3]}`, hybridCapable: major > 3 || (major === 3 && minor >= 5) };
}

// The TLS key exchange groups nginx offers, from `nginx -T`:
//   configured  false when no ssl_ecdh_curve / ssl_conf_command Groups line is
//               active (OpenSSL's default list, which includes plain X25519
//               and P-256 next to the hybrids)
//   groups      the first configured list
//   hybrid      a post-quantum hybrid (…MLKEM…) is in it
//   fallbacks   classic groups on the accelerated phase-out that are still
//               offered (X25519, P-256). Keep them only while old clients
//               need them, then remove them.
const PHASE_OUT_GROUPS = { x25519: 'X25519', prime256v1: 'P-256', secp256r1: 'P-256', 'p-256': 'P-256' };
export function parseTlsGroups(config) {
  const active = config.split('\n').map((line) => line.replace(/#.*$/, ''));
  const lists = [];
  for (const line of active) {
    const m = line.match(/^\s*(?:ssl_ecdh_curve|ssl_conf_command\s+(?:Groups|Curves))\s+([^;]+);/);
    if (m) lists.push(m[1].trim());
  }
  if (lists.length === 0) {
    return { configured: false, groups: [], hybrid: null, fallbacks: ['X25519', 'P-256'], state: 'default' };
  }
  const groups = lists[0].split(':').map((g) => g.trim().replace(/^[?*]+/, '')).filter(Boolean);
  const hybrid = groups.some((g) => /mlkem/i.test(g));
  const fallbacks = [...new Set(groups.map((g) => PHASE_OUT_GROUPS[g.toLowerCase()]).filter(Boolean))];
  const state = !hybrid ? 'no-hybrid' : fallbacks.length ? 'fallbacks' : 'ok';
  return { configured: true, groups, hybrid, fallbacks, state, differing: new Set(lists).size > 1 };
}

// Collects everything with fixed commands. `run(cmd)` resolves to
// { stdout, stderr, exitCode } (docker exec in the SWAG container);
// `inspect()` resolves to the container's details. With
// options.proxyProtocolFrom (a SWAG behind a PROXY-protocol relay), every
// server block is checked for the PROXY lines.
export async function collect(run, inspect = async () => null, options = {}) {
  const safe = async (cmd) => {
    try {
      return await run(cmd);
    } catch (err) {
      return { stdout: '', stderr: err.message, exitCode: -1 };
    }
  };

  // SWAG installs PHP from Alpine, where the command can carry the version
  // ("php85"); try the plain name first
  const php = async () => {
    for (const name of ['php', 'php85', 'php84', 'php83']) {
      const r = await safe([name, '-v']);
      if (r.exitCode === 0) return r;
    }
    return { stdout: '', stderr: '', exitCode: 127 };
  };

  const [details, nginxV, phpV, nginxT, cert, renew, opensslV] = await Promise.all([
    inspect().catch(() => null),
    safe(['nginx', '-v']),
    php(),
    safe(['nginx', '-T']),
    safe(['cat', CERT_PATH]),
    safe(['test', '-x', RENEW_SCRIPT]),
    safe(['openssl', 'version']),
  ]);
  const config = nginxT.exitCode === 0 ? nginxT.stdout + nginxT.stderr : null;

  // For a SWAG behind a relay: every server block must take the PROXY
  // header. For any other SWAG, only say so if PROXY lines are found anyway.
  let proxy = null;
  if (config && options.proxyProtocolFrom?.length) {
    proxy = { expected: true, trusted: options.proxyProtocolFrom, ...proxyProtocol.check(config) };
  } else if (config && /^\s*listen\s[^;#]*\bproxy_protocol\b/m.test(config)) {
    proxy = { expected: false, detected: true };
  }

  let certificate = null;
  let certError = null;
  if (cert.exitCode === 0) {
    try {
      certificate = parseCertificate(cert.stdout);
    } catch {
      certError = 'The certificate file could not be read';
    }
  } else {
    certError = `No certificate found at ${CERT_PATH}`;
  }

  return {
    image: parseImage(details),
    nginx: parseNginxVersion(nginxV.stdout + nginxV.stderr),
    php: parsePhpVersion(phpV.stdout),
    openssl: parseOpenSslVersion(opensslV.stdout + opensslV.stderr),
    protocols: config ? parseProtocols(config) : null,
    tlsGroups: config ? parseTlsGroups(config) : null,
    proxyProtocol: proxy,
    certificate,
    certError,
    canRenew: renew.exitCode === 0,
  };
}
