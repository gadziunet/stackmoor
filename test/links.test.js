import test from 'node:test';
import assert from 'node:assert/strict';
import { openTargets, portHost, setupCodeFromHash, pangolinTargets, openChoice, localPanelTarget, localReachable } from '../public/links.js';

const containers = [{ ports: ['3001→3001/tcp', '8443→443/tcp', '53→53/udp'] }];

test('links: panel opened by IP – ports on that IP', () => {
  assert.deepEqual(openTargets({ containers, hostname: '192.168.1.10', serverIp: '192.168.1.20' }),
    ['http://192.168.1.10:3001', 'https://192.168.1.10:8443']);
});

test('links: panel opened by its domain – ports on the server address, not the domain', () => {
  assert.deepEqual(openTargets({ containers, hostname: 'panel.example.com', serverIp: '192.168.1.10' }),
    ['http://192.168.1.10:3001', 'https://192.168.1.10:8443']);
});

test('links: a name without a known server address stays as it is', () => {
  assert.equal(portHost('server.local', null), 'server.local');
  assert.equal(portHost('::1', '192.168.1.10'), '[::1]');
});

test('links: a stack with subdomains opens them (https through Caddy), whatever the panel address', () => {
  const routes = [{ subdomain: 'kuma' }, { subdomain: 'kuma' }, { subdomain: 'status' }];
  assert.deepEqual(openTargets({ domain: 'example.com', routes, containers, hostname: 'panel.example.com', serverIp: '192.168.1.10' }),
    ['https://kuma.example.com', 'https://status.example.com']);
  // no subdomains left: back to the ports
  assert.deepEqual(openTargets({ domain: 'example.com', routes: [], containers, hostname: '192.168.1.10' }),
    ['http://192.168.1.10:3001', 'https://192.168.1.10:8443']);
});

test('setup link: the code after #setup= and nothing else', () => {
  assert.equal(setupCodeFromHash('#setup=K7QM-4XWD-9TPA'), 'K7QM-4XWD-9TPA');
  assert.equal(setupCodeFromHash('#setup=k7qm4xwd9tpa'), 'k7qm4xwd9tpa');
  assert.equal(setupCodeFromHash('#/stack/demo'), null);
  assert.equal(setupCodeFromHash('#setup='), null);
  assert.equal(setupCodeFromHash('#setup=<script>'), null);
  assert.equal(setupCodeFromHash(''), null);
});

test('links: Pangolin addresses of a stack', () => {
  assert.deepEqual(pangolinTargets({ pangolin: { addresses: ['app.example.com', 'app.example.com', ''] } }), ['https://app.example.com']);
  assert.deepEqual(pangolinTargets(null), []);
});

test('links: panel opened through Pangolin – the button opens the Pangolin address', () => {
  const local = ['https://app.local.example.com'];
  assert.deepEqual(openChoice({ pangolin: { viaPangolin: true, addresses: ['app.example.com'] } }, local),
    { urls: ['https://app.example.com'], noPangolin: false });
  // no Pangolin address: say so instead of opening a local one
  assert.deepEqual(openChoice({ pangolin: { viaPangolin: true, addresses: [] } }, local), { urls: [], noPangolin: true });
  // nothing to open at all: no button
  assert.deepEqual(openChoice({ pangolin: { viaPangolin: true, addresses: [] } }, []), { urls: [], noPangolin: false });
  // opened locally: local addresses as before
  assert.deepEqual(openChoice({ pangolin: { viaPangolin: false, addresses: ['app.example.com'] } }, local), { urls: local, noPangolin: false });
  assert.deepEqual(openChoice(null, local), { urls: local, noPangolin: false });
});

const lp = { enabled: true, hostname: 'stackmoor.pangolin.example.com', pangolinHost: 'stackmoor.pangolin.example.com', localUrl: 'https://stackmoor.local.example.com' };

test('local redirect: opened through Pangolin with the option on – the local address', () => {
  assert.equal(localPanelTarget(lp), 'https://stackmoor.local.example.com');
  assert.equal(localPanelTarget({ ...lp, hostname: 'StackMoor.Pangolin.Example.com' }), 'https://stackmoor.local.example.com');
  assert.equal(localPanelTarget({ ...lp, localUrl: 'https://stackmoor.local.example.com:8443/' }), 'https://stackmoor.local.example.com:8443');
});

test('local redirect: off by default, and never on the local address itself (no loop)', () => {
  assert.equal(localPanelTarget({ ...lp, enabled: false }), '');
  assert.equal(localPanelTarget({ ...lp, hostname: 'stackmoor.local.example.com' }), '');
  assert.equal(localPanelTarget({ ...lp, hostname: '192.168.1.10' }), '');
});

test('local redirect: nothing without a Pangolin address or an https local address', () => {
  assert.equal(localPanelTarget({ ...lp, pangolinHost: undefined }), '');
  assert.equal(localPanelTarget({ ...lp, localUrl: '' }), '');
  assert.equal(localPanelTarget({ ...lp, localUrl: 'http://192.168.1.10:3000' }), '');
});

test('local redirect: reachable when the request goes through, not when it fails', async () => {
  let asked = '';
  assert.equal(await localReachable('https://stackmoor.local.example.com', { fetchFn: async (u, o) => { asked = u; assert.equal(o.mode, 'no-cors'); } }), true);
  assert.equal(asked, 'https://stackmoor.local.example.com/api/state');
  assert.equal(await localReachable('https://stackmoor.local.example.com', { fetchFn: async () => { throw new TypeError('Failed to fetch'); } }), false);
});
