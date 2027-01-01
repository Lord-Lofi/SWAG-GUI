import { test } from 'node:test';
import assert from 'node:assert/strict';
import { fromEnv } from '../src/lib/instances.js';

test('defaults to external and internal, using the original variable names', () => {
  const { list, problems } = fromEnv({
    SWAG_EXTERNAL_CONTAINER: 'swag-ext', SWAG_EXTERNAL_CONFS_PATH: '/mnt/swag-external/proxy-confs',
    SWAG_INTERNAL_CONTAINER: 'swag-int', SWAG_INTERNAL_CONFS_PATH: '/mnt/swag-internal/proxy-confs',
  });
  assert.deepEqual(problems, []);
  assert.deepEqual(list, [
    { id: 'external', label: 'swag-external', container: 'swag-ext', confsPath: '/mnt/swag-external/proxy-confs' },
    { id: 'internal', label: 'swag-internal', container: 'swag-int', confsPath: '/mnt/swag-internal/proxy-confs' },
  ]);
});

test('any number of instances, in the listed order, with optional labels', () => {
  const { list, problems } = fromEnv({
    SWAG_INSTANCES: ' plex , home-lab ',
    SWAG_PLEX_CONTAINER: 'swag-plex', SWAG_PLEX_CONFS_PATH: '/mnt/swag-plex/proxy-confs', SWAG_PLEX_LABEL: 'Plex (external)',
    SWAG_HOME_LAB_CONTAINER: 'swag-lab', SWAG_HOME_LAB_CONFS_PATH: '/mnt/swag-lab/proxy-confs',
  });
  assert.deepEqual(problems, []);
  assert.deepEqual(list.map((i) => [i.id, i.label, i.container]), [
    ['plex', 'Plex (external)', 'swag-plex'],
    ['home-lab', 'swag-home-lab', 'swag-lab'],
  ]);
});

test('reports bad ids, repeats and missing settings without failing', () => {
  const { list, problems } = fromEnv({ SWAG_INSTANCES: 'one,One,../x,Bad_Id,,two', SWAG_ONE_CONTAINER: 'a', SWAG_ONE_CONFS_PATH: '/p' });
  assert.deepEqual(list.map((i) => i.id), ['one', 'two']);
  assert.equal(problems.length, 5);
  assert.ok(problems.some((p) => p.includes('listed twice')));
  assert.ok(problems.some((p) => p.includes('SWAG_TWO_CONTAINER is not set')));
  assert.equal(list[1].container, undefined);
});

test('ids that would clash with object properties are just ids', () => {
  const { list } = fromEnv({ SWAG_INSTANCES: 'constructor,proto' });
  assert.deepEqual(list.map((i) => i.id), ['constructor', 'proto']);
});

test('an instance can be marked as behind a PROXY-protocol relay', () => {
  const base = { SWAG_INSTANCES: 'edge,home', SWAG_EDGE_CONTAINER: 'swag', SWAG_EDGE_CONFS_PATH: '/p', SWAG_HOME_CONTAINER: 'swag-home', SWAG_HOME_CONFS_PATH: '/q' };
  const { list, problems } = fromEnv({ ...base, SWAG_EDGE_PROXY_PROTOCOL_FROM: '192.0.2.0/24, 2001:db8::/32' });
  assert.deepEqual(problems, []);
  assert.deepEqual(list[0].proxyProtocolFrom, ['192.0.2.0/24', '2001:db8::/32']);
  assert.equal('proxyProtocolFrom' in list[1], false, 'other instances are unchanged');

  const bad = fromEnv({ ...base, SWAG_EDGE_PROXY_PROTOCOL_FROM: '192.0.2.0/24; include /x' });
  assert.equal(bad.problems.length, 1);
  assert.match(bad.list[0].proxyProtocolError, /SWAG_EDGE_PROXY_PROTOCOL_FROM/);
  assert.equal(bad.list[0].proxyProtocolFrom, undefined);
});
