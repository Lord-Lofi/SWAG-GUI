import { test } from 'node:test';
import assert from 'node:assert/strict';
import { validateHost, fileNameFor, renderHostConf, parseHostConf } from '../src/lib/proxyHost.js';

const good = { subdomain: 'plex', upstreamApp: 'plex', upstreamPort: 32400, upstreamProto: 'http', auth: 'none', errorPages: false, allowList: [], maxBodySize: '0' };

test('accepts a normal host and fills defaults', () => {
  assert.deepEqual(validateHost(good), good);
  const d = validateHost({ subdomain: 'Home-Assistant ', upstreamApp: '192.168.1.20', upstreamPort: '8123' });
  assert.equal(d.subdomain, 'home-assistant');
  assert.equal(d.upstreamPort, 8123);
  assert.equal(d.upstreamProto, 'http');
  assert.equal(d.auth, 'authelia', 'Authelia is the default sign-in');
  assert.equal(d.errorPages, true, 'error pages are on unless switched off');
});

test('builds the SWAG file name', () => {
  assert.equal(fileNameFor('plex'), 'plex.subdomain.conf');
});

// Anything that could break out of the nginx value and add directives
const injections = [
  'plex; include /config/keys/cert.key',
  'plex\nserver { }',
  'plex }',
  'a b',
  '"plex"',
  "plex'",
  '$host',
  'plex#',
  '../plex',
  '-plex',
  '',
];

for (const bad of injections) {
  test(`rejects subdomain ${JSON.stringify(bad)}`, () => {
    assert.throws(() => validateHost({ ...good, subdomain: bad }), { status: 400, field: 'subdomain' });
  });
  test(`rejects upstreamApp ${JSON.stringify(bad)}`, () => {
    assert.throws(() => validateHost({ ...good, upstreamApp: bad }), { status: 400, field: 'upstreamApp' });
  });
}

test('rejects bad ports, protocols and toggles', () => {
  for (const p of [0, 65536, -1, 1.5, 'abc', '80; x', null]) {
    assert.throws(() => validateHost({ ...good, upstreamPort: p }), { field: 'upstreamPort' });
  }
  for (const p of ['ftp', 'HTTP', 'http;', '']) {
    assert.throws(() => validateHost({ ...good, upstreamProto: p }), { field: 'upstreamProto' });
  }
  for (const a of ['Authentik', 'ldap', 'none;', true, '']) {
    assert.throws(() => validateHost({ ...good, auth: a }), { field: 'auth' });
  }
  const { auth: _omit, ...legacy } = good;
  assert.throws(() => validateHost({ ...legacy, authelia: 'yes' }), { field: 'authelia' });
  assert.throws(() => validateHost({ ...good, errorPages: 'on' }), { field: 'errorPages' });
  assert.throws(() => validateHost(null), { field: 'body' });
});

test('renders a config with Authelia on', () => {
  const conf = renderHostConf(validateHost({ ...good, auth: 'authelia' }), new Date('2026-11-16T00:00:00Z'));
  assert.match(conf, /^## Version 2026\/11\/16$/m);
  assert.match(conf, /^    server_name plex\.\*;$/m);
  assert.match(conf, /^    include \/config\/nginx\/authelia-server\.conf;$/m);
  assert.match(conf, /^        include \/config\/nginx\/authelia-location\.conf;$/m);
  assert.match(conf, /^        set \$upstream_port 32400;$/m);
  assert.equal((conf.match(/{/g) || []).length, (conf.match(/}/g) || []).length, 'balanced braces');
});

test('renders a config with Authentik on', () => {
  const conf = renderHostConf(validateHost({ ...good, auth: 'authentik' }));
  assert.match(conf, /^    include \/config\/nginx\/authentik-server\.conf;$/m);
  assert.match(conf, /^        include \/config\/nginx\/authentik-location\.conf;$/m);
  assert.match(conf, /# Authentik: sign-in required/);
  assert.doesNotMatch(conf, /authelia/, 'only one provider');
});

test('older clients sending authelia: true/false still work', () => {
  const { auth: _omit, ...legacy } = good;
  assert.equal(validateHost({ ...legacy, authelia: true }).auth, 'authelia');
  assert.equal(validateHost({ ...legacy, authelia: false }).auth, 'none');
});

test('renders a config with no sign-in (Authelia lines commented out)', () => {
  const conf = renderHostConf(validateHost(good));
  assert.match(conf, /^    #include \/config\/nginx\/authelia-server\.conf;$/m);
  assert.match(conf, /^        #include \/config\/nginx\/authelia-location\.conf;$/m);
  assert.doesNotMatch(conf, /^\s+include \/config\/nginx\/authelia/m);
  assert.match(conf, /# Authelia: off\./);
});

test('includes the error-pages snippet only when switched on', () => {
  const on = renderHostConf(validateHost({ ...good, errorPages: true }));
  const off = renderHostConf(validateHost(good));
  const line = /^    include \/config\/nginx\/proxy-confs\/errorpages\.conf;$/m;
  assert.match(on, line);
  assert.doesNotMatch(off, /errorpages/);
});

test('reads every form option back from a generated host', () => {
  for (const auth of ['authelia', 'authentik', 'none']) {
    for (const errorPages of [true, false]) {
      const host = { ...good, upstreamProto: 'https', auth, errorPages };
      assert.deepEqual(parseHostConf(renderHostConf(host, new Date('2026-01-02T12:00:00Z'))), host);
    }
  }
});

test('refuses files changed by hand or not made by the form', () => {
  const conf = renderHostConf(good);
  assert.equal(parseHostConf(conf.replace('client_max_body_size 0;', 'client_max_body_size 0;\n    add_header X-Test 1;')), null);
  assert.equal(parseHostConf(conf.replace('# Created by SWAG Config GUI\n', '')), null);
  assert.equal(parseHostConf(conf + '\n'), null);
  assert.equal(parseHostConf('server { }'), null);
  assert.equal(parseHostConf(undefined), null);
});

test('accepts addresses and ranges for the allow list', () => {
  const list = [' 192.168.1.20 ', '10.0.0.0/8', '172.16.0.0/12', 'fd00::/8', '::1', '2001:db8::/32', '', '10.0.0.0/8'];
  assert.deepEqual(validateHost({ ...good, allowList: list }).allowList,
    ['192.168.1.20', '10.0.0.0/8', '172.16.0.0/12', 'fd00::/8', '::1', '2001:db8::/32'], 'trimmed, blanks and repeats dropped');
});

const badAllow = ['all', 'any', '192.168.1.0/33', '::/129', '1.2.3.4/', '1.2.3.4/8/8', '300.1.1.1', '01.2.3.4',
  'fe80::1%eth0', '10.0.0.0/8; include /etc/passwd', '10.0.0.0/8\nallow all', 'unix:', '$remote_addr', 'localhost'];
for (const bad of badAllow) {
  test(`rejects allow list entry ${JSON.stringify(bad)}`, () => {
    assert.throws(() => validateHost({ ...good, allowList: [bad] }), { status: 400, field: 'allowList' });
  });
}

test('rejects a non-list allow list and too many entries', () => {
  assert.throws(() => validateHost({ ...good, allowList: '10.0.0.0/8' }), { field: 'allowList' });
  const many = Array.from({ length: 51 }, (_, i) => `10.0.0.${i}`);
  assert.throws(() => validateHost({ ...good, allowList: many }), { field: 'allowList' });
});

test('renders the allow list and reads it back', () => {
  const host = { ...good, errorPages: true, allowList: ['192.168.0.0/16', 'fd00::/8'] };
  const conf = renderHostConf(host);
  assert.match(conf, /    allow 192\.168\.0\.0\/16;\n    allow fd00::\/8;\n    deny all;\n/);
  assert.deepEqual(parseHostConf(conf), host);
  assert.doesNotMatch(renderHostConf(good), /deny all/, 'no allow list means anyone may connect');
});

test('upload size limit: unlimited by default, or whole MB / GB', () => {
  assert.equal(validateHost({ ...good, maxBodySize: undefined }).maxBodySize, '0');
  for (const [given, stored] of [['0', '0'], ['1m', '1m'], ['100M', '100m'], [' 10g ', '10g'], ['99999g', '99999g']]) {
    assert.equal(validateHost({ ...good, maxBodySize: given }).maxBodySize, stored);
  }
  for (const bad of ['', '-1m', '1.5g', '100', '100k', '01m', '100000m', '1m;', '1m include x', '1t']) {
    assert.throws(() => validateHost({ ...good, maxBodySize: bad }), { status: 400, field: 'maxBodySize' }, bad);
  }
  const conf = renderHostConf({ ...good, maxBodySize: '100m' });
  assert.match(conf, /^    client_max_body_size 100m;$/m);
  assert.equal(parseHostConf(conf).maxBodySize, '100m');
});

test('hosts made before the upload-size option still open in the form unchanged', () => {
  // Files written by earlier versions always had "client_max_body_size 0;"
  const old = renderHostConf({ ...good, maxBodySize: undefined }, new Date('2026-11-01T00:00:00Z'));
  assert.match(old, /client_max_body_size 0;/);
  const parsed = parseHostConf(old);
  assert.equal(parsed.maxBodySize, '0');
  assert.equal(renderHostConf(parsed, new Date('2026-11-01T00:00:00Z')), old);
});

test('a SWAG behind a PROXY-protocol relay gets the PROXY lines, and the form can still edit the file', () => {
  const opts = { proxyProtocolFrom: ['192.0.2.0/24'] };
  const now = new Date('2026-12-31T00:00:00Z');
  const host = validateHost({ ...good, subdomain: 'photos' });
  const conf = renderHostConf(host, now, opts);
  assert.match(conf, /^    listen 443 ssl proxy_protocol;\n    listen \[::\]:443 ssl proxy_protocol;\n\n    # Behind a TCP passthrough[^\n]*\n    set_real_ip_from 192\.0\.2\.0\/24;\n    real_ip_header proxy_protocol;\n\n    server_name photos\.\*;/m);
  assert.deepEqual(parseHostConf(conf, opts), host, 'managed: the form reads it back');
  assert.equal(parseHostConf(conf), null, 'on an instance without the setting it is not the form\'s file');

  // Made before the instance was marked as behind a relay: still editable,
  // and saving it with the form adds the PROXY lines
  const legacy = renderHostConf(host, now);
  assert.deepEqual(parseHostConf(legacy, opts), host);
  assert.doesNotMatch(legacy, /proxy_protocol/);

  // Without the option, nothing changes from earlier versions
  assert.match(legacy, /^    listen 443 ssl;\n    listen \[::\]:443 ssl;\n\n    server_name photos\.\*;/m);
});
