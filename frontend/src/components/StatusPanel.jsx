import { useState, useEffect, useCallback } from 'react';
import { api } from '../api/client.js';

// Health of one SWAG instance: the SWAG image and its age (nginx, PHP and
// certbot only update with a new image), HTTP/2 / HTTP/3, the certificate
// and its key type, the TLS key exchange groups, and for a SWAG behind a
// PROXY-protocol relay, whether every server block accepts the PROXY header.
// Read-only, except for the renewal check, which runs SWAG's own renewal
// script.
const TONE = {
  ok:      'border-green-900 bg-green-950/40 text-green-300',
  warning: 'border-amber-800 bg-amber-950/40 text-amber-300',
  bad:     'border-red-900 bg-red-950/50 text-red-300',
  unknown: 'border-gray-800 bg-gray-900 text-gray-400',
};

function Card({ title, tone = 'unknown', children }) {
  return (
    <section className={`rounded-sm border p-4 ${TONE[tone]}`}>
      <h3 className="text-xs uppercase tracking-wide opacity-80 mb-2">{title}</h3>
      <div className="text-sm text-gray-200">{children}</div>
    </section>
  );
}

function ImageCard({ image, nginx, php }) {
  const tone = image.state === 'ok' ? 'ok' : image.state === 'old' ? 'warning' : 'unknown';
  return (
    <Card title="SWAG image" tone={tone}>
      <p className="font-mono text-lg">{image.version ?? 'Unknown version'}</p>
      {image.built && (
        <p className="text-xs mt-1">
          Built {new Date(image.built).toLocaleDateString()} ({image.ageDays === 0 ? 'today' : `${image.ageDays} day${image.ageDays === 1 ? '' : 's'} ago`})
        </p>
      )}
      {image.state === 'old' && (
        <p className="text-xs mt-1">
          linuxserver.io rebuilds SWAG at least weekly, and security fixes for nginx and PHP arrive that way. This one is over a month old.
        </p>
      )}
      <p className="text-xs text-gray-400 mt-2">
        nginx <span className="font-mono">{nginx ?? 'not found'}</span> · PHP <span className="font-mono">{php ?? 'not found'}</span>
      </p>
      {image.reference && <p className="font-mono text-[11px] text-gray-500 mt-1 break-all">{image.reference}</p>}
      <p className="text-[11px] text-gray-500 mt-2">
        To update: <span className="font-mono">docker compose pull swag &amp;&amp; docker compose up -d swag</span>
      </p>
    </Card>
  );
}

function Where({ items }) {
  return (
    <ul className="mt-1 space-y-0.5">
      {items.map((w) => (
        <li key={`${w.file}|${w.server}`} className="font-mono text-[11px] break-all">
          {w.server} <span className="text-gray-500">({w.file ?? 'unknown file'})</span>
        </li>
      ))}
    </ul>
  );
}

function TlsCard({ groups, openssl }) {
  const tone = !groups ? 'warning' : groups.state === 'ok' ? 'ok' : groups.state === 'no-hybrid' ? 'bad' : 'warning';
  return (
    <Card title="TLS key exchange" tone={tone}>
      {!groups ? (
        <p>Couldn't read nginx's configuration.</p>
      ) : (
        <>
          {groups.configured ? (
            <p className="font-mono text-xs break-all">{groups.groups.join(' : ')}</p>
          ) : (
            <p>No list set (<span className="font-mono text-xs">ssl_ecdh_curve</span>): OpenSSL's default, which offers plain X25519 and P-256 next to the hybrids.</p>
          )}
          {groups.state === 'no-hybrid' && (
            <p className="text-xs mt-1">No post-quantum hybrid (…MLKEM…) in the list, so recorded traffic isn't protected against future quantum computers.</p>
          )}
          {groups.fallbacks?.length > 0 && (
            <p className="text-xs mt-1">
              Still offered: <span className="font-medium">{groups.fallbacks.join(', ')}</span>. These are on the accelerated phase-out (US joint statement, 30 Dec 2026). Keep them only while clients that can't do better need them, then remove them.
            </p>
          )}
          {groups.differing && <p className="text-xs mt-1">Different server blocks set different lists; the first one is shown.</p>}
        </>
      )}
      <p className="text-xs text-gray-400 mt-2">
        OpenSSL <span className="font-mono">{openssl?.version ?? 'not found'}</span>
        {openssl && !openssl.hybridCapable && ' (the hybrids need 3.5 or newer)'}
      </p>
    </Card>
  );
}

function ProxyCard({ proxy, http3 }) {
  if (proxy.expected === false) {
    return (
      <Card title="PROXY protocol" tone="warning">
        <p>Some server blocks accept the PROXY header, but this instance isn't marked as behind a relay, so new hosts won't get those lines.</p>
        <p className="text-xs text-gray-400 mt-1">Set <span className="font-mono">SWAG_&lt;ID&gt;_PROXY_PROTOCOL_FROM</span> in the GUI's .env if this SWAG is behind a PROXY-protocol relay.</p>
      </Card>
    );
  }
  const problems = proxy.missing.length + proxy.noRealIp.length + proxy.quic.length;
  return (
    <Card title="PROXY protocol" tone={problems ? 'bad' : 'ok'}>
      <p>Behind a relay, trusted: <span className="font-mono text-xs">{proxy.trusted.join(', ')}</span></p>
      <p className="text-xs mt-1">{proxy.ok} server block{proxy.ok === 1 ? '' : 's'} set up correctly.</p>
      {proxy.missing.length > 0 && (
        <div className="text-xs mt-2">
          <p className="font-medium">No proxy_protocol on the 443 listen lines (connections through the relay fail):</p>
          <Where items={proxy.missing} />
        </div>
      )}
      {proxy.noRealIp.length > 0 && (
        <div className="text-xs mt-2">
          <p className="font-medium">No real_ip_header proxy_protocol (every visitor looks like the relay):</p>
          <Where items={proxy.noRealIp} />
        </div>
      )}
      {(proxy.quic.length > 0 || http3) && (
        <div className="text-xs mt-2">
          <p className="font-medium">HTTP/3 (quic) is on, which can't work through a TCP passthrough:</p>
          <Where items={proxy.quic} />
        </div>
      )}
    </Card>
  );
}

export default function StatusPanel({ instanceId }) {
  const [data, setData]         = useState(null);
  const [error, setError]       = useState(null);
  const [loading, setLoading]   = useState(true);
  const [renewing, setRenewing] = useState(false);
  const [renewOut, setRenewOut] = useState(null);

  const load = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      setData(await api.status.get(instanceId));
    } catch (err) {
      setError(err.message);
    } finally {
      setLoading(false);
    }
  }, [instanceId]);

  useEffect(() => {
    setData(null);
    setRenewOut(null);
    load();
  }, [load]);

  async function handleRenew() {
    setRenewing(true);
    setRenewOut(null);
    try {
      const r = await api.status.renew(instanceId);
      setRenewOut({ ok: true, text: r.output || 'Renewal check finished.' });
    } catch (err) {
      setRenewOut({ ok: false, text: `${err.message}${err.data?.output ? `\n\n${err.data.output}` : ''}` });
    } finally {
      setRenewing(false);
      load();
    }
  }

  if (loading && !data) return <p className="text-gray-600 text-sm mt-4">Checking…</p>;
  if (error) return <p className="text-red-300 text-sm mt-4">Couldn't read the status: {error}</p>;
  if (!data) return null;

  const cert = data.certificate;
  const certTone = !cert ? 'unknown' : cert.state === 'ok' ? 'ok' : cert.state === 'warning' ? 'warning' : 'bad';
  const p = data.protocols;

  return (
    <div className="mt-2 flex flex-col gap-3">
      <div className="grid gap-3 md:grid-cols-3">
        <ImageCard image={data.image} nginx={data.nginx} php={data.php} />
        <Card title="Protocols" tone={p ? 'unknown' : 'warning'}>
          {p ? (
            <ul className="space-y-1">
              <li>HTTP/2: <span className="font-medium">{p.http2 ? 'on' : 'off'}</span></li>
              <li>HTTP/3 (QUIC): <span className="font-medium">{p.http3 ? 'on' : 'off'}</span></li>
              <li className="text-[11px] text-gray-500 pt-1">
                Useful during an incident: several nginx flaws only affect sites with HTTP/2 or HTTP/3 on.
              </li>
            </ul>
          ) : (
            <p>Couldn't read nginx's configuration.</p>
          )}
        </Card>

        <Card title="Certificate" tone={certTone}>
          {cert ? (
            <>
              <p>
                {cert.state === 'expired' ? 'Expired' : 'Expires'}{' '}
                <span className="font-medium">{new Date(cert.expires).toLocaleDateString()}</span>
                {cert.state !== 'expired' && <> ({cert.daysLeft} days left)</>}
              </p>
              {cert.state === 'warning' && (
                <p className="text-xs mt-1">Renewal normally happens with 30 days left, so it may be failing. Run a check below and read the output.</p>
              )}
              <p className="text-xs text-gray-400 mt-1">Issued by {cert.issuer ?? 'unknown'}</p>
              {cert.keyType && (
                <p className="text-xs mt-1">
                  Key: <span className="font-mono">{cert.keyType}</span>
                  {cert.keyState === 'phase-out' && (
                    <span className="block text-amber-300 mt-0.5">On the accelerated phase-out (NIST disallows new P-256 and Ed25519 signatures after 2027). Request a P-384 certificate: key-type = ecdsa and elliptic-curve = secp384r1 in certbot's cli.ini.</span>
                  )}
                </p>
              )}
              <p className="font-mono text-xs text-gray-400 mt-1 break-all">{cert.domains.join(', ')}</p>
            </>
          ) : (
            <p>{data.certError}</p>
          )}
          {data.canRenew && (
            <button
              onClick={handleRenew}
              disabled={renewing}
              title="Runs SWAG's own renewal script. Certificates are only renewed when due."
              className="mt-3 px-3 py-1 rounded-sm text-xs bg-gray-800 hover:bg-gray-700 text-gray-200 border border-gray-700 disabled:opacity-40"
            >
              {renewing ? 'Checking… (can take a minute)' : 'Run renewal check'}
            </button>
          )}
        </Card>
      </div>

      <div className="grid gap-3 md:grid-cols-2">
        <TlsCard groups={data.tlsGroups} openssl={data.openssl} />
        {data.proxyProtocol && <ProxyCard proxy={data.proxyProtocol} http3={p?.http3} />}
      </div>

      {renewOut && (
        <pre className={`rounded-sm border p-3 text-xs whitespace-pre-wrap max-h-64 overflow-auto ${renewOut.ok ? 'border-gray-800 bg-gray-950 text-gray-300' : 'border-red-800 bg-red-950 text-red-300'}`}>
          {renewOut.text}
        </pre>
      )}

      <div>
        <button onClick={load} disabled={loading} className="text-xs text-gray-500 hover:text-gray-300 disabled:opacity-40">
          {loading ? 'Checking…' : 'Check again'}
        </button>
      </div>
    </div>
  );
}
