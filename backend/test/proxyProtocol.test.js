import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as pp from '../src/lib/proxyProtocol.js';

// Documentation ranges (RFC 5737 / RFC 3849), not anyone's network
const TRUSTED = ['192.0.2.0/24'];

test('accepts addresses and ranges, rejects anything else', () => {
  assert.deepEqual(pp.parseTrusted(' 192.0.2.0/24 , 198.51.100.7 ,2001:db8::/32'), ['192.0.2.0/24', '198.51.100.7', '2001:db8::/32']);
  for (const bad of ['', ' , ', '192.0.2.0/33', '256.1.1.1', '192.0.2.1; include /x', '10.0.0.0/8\nserver {', 'example.com', '2001:db8::1::2', 'all']) {
    assert.throws(() => pp.parseTrusted(bad), Error, JSON.stringify(bad));
  }
  assert.throws(() => pp.parseTrusted(Array(9).fill('192.0.2.1').join(',')), /at most 8/);
});

test('adds proxy_protocol and the real-IP lines to a linuxserver.io-style config', () => {
  const sample = `server {
    listen 443 ssl;
    listen [::]:443 ssl;
    # listen 443 quic;

    server_name plex.*;

    location / {
        proxy_pass http://plex:32400;
    }
}
`;
  const out = pp.apply(sample, TRUSTED);
  assert.equal(out, `server {
    listen 443 ssl proxy_protocol;
    listen [::]:443 ssl proxy_protocol;

    # Behind a TCP passthrough: the visitor's real address comes from the PROXY header
    set_real_ip_from 192.0.2.0/24;
    real_ip_header proxy_protocol;
    # listen 443 quic;

    server_name plex.*;

    location / {
        proxy_pass http://plex:32400;
    }
}
`);
  assert.equal(pp.apply(out, TRUSTED), out, 'running it again changes nothing');
});

test('handles several server blocks, default_server, and leaves port 80 and quic alone', () => {
  const conf = `server {
    listen 80 default_server;
    return 301 https://$host$request_uri;
}

server {
    listen 443 ssl default_server;
    listen 443 quic reuseport default_server;
    server_name _;
}
`;
  const out = pp.apply(conf, ['192.0.2.1', '2001:db8::1']);
  assert.match(out, /listen 80 default_server;/);
  assert.match(out, /listen 443 ssl default_server proxy_protocol;/);
  assert.match(out, /listen 443 quic reuseport default_server;/, 'quic (UDP) is not touched');
  assert.equal((out.match(/real_ip_header proxy_protocol;/g) ?? []).length, 1, 'only the 443 block gets real-IP lines');
  assert.match(out, /set_real_ip_from 192\.0\.2\.1;\n\s+set_real_ip_from 2001:db8::1;/);
});

test('keeps existing real-IP lines and does not duplicate proxy_protocol', () => {
  const conf = `server {
    listen 443 ssl proxy_protocol;
    set_real_ip_from 192.0.2.0/24;
    real_ip_header proxy_protocol;
    server_name x.*;
}
`;
  assert.equal(pp.apply(conf, TRUSTED), conf);
});

test('checks a whole nginx -T output and names the files with problems', () => {
  const nginxT = `# configuration file /config/nginx/site-confs/default.conf:
server {
    listen 443 ssl proxy_protocol default_server;
    real_ip_header proxy_protocol;
    server_name _;
}
# configuration file /config/nginx/proxy-confs/plex.subdomain.conf:
server {
    listen 443 ssl;
    server_name plex.*;
}
# configuration file /config/nginx/proxy-confs/photos.subdomain.conf:
server {
    listen 443 ssl proxy_protocol;
    server_name photos.*;
    location / { proxy_pass http://x; }
}
# configuration file /config/nginx/proxy-confs/music.subdomain.conf:
server {
    listen 443 ssl proxy_protocol;
    listen 443 quic;
    real_ip_header proxy_protocol;
    server_name music.*;
}
# configuration file /config/nginx/site-confs/redirect.conf:
server {
    listen 80;
    server_name _;
}
`;
  const r = pp.check(nginxT);
  assert.equal(r.ok, 1);
  assert.deepEqual(r.missing, [{ file: '/config/nginx/proxy-confs/plex.subdomain.conf', server: 'plex.*' }]);
  assert.deepEqual(r.noRealIp, [{ file: '/config/nginx/proxy-confs/photos.subdomain.conf', server: 'photos.*' }]);
  assert.deepEqual(r.quic, [{ file: '/config/nginx/proxy-confs/music.subdomain.conf', server: 'music.*' }]);
});

test('"server" inside another word is not a server block', () => {
  const lines = 'upstream myserver {\n    server 192.0.2.1:443;\n}\nserver {\n    listen 443 ssl;\n}'.split('\n');
  assert.deepEqual(pp.serverBlocks(lines), [{ start: 3, end: 5 }]);
});
