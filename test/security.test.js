// Fixes from the security review of 26.12.2026 (docs/security-26-12-2026.md).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { isReservedName, isStackName } from '../src/names.js';
import { writeFileAtomic, staysInside } from '../src/safe-write.js';
import { snapshotStack } from '../src/backup-plan.js';
import { openDb } from '../src/db.js';
import { createSession, sessionMiddleware, destroySession } from '../src/auth.js';
import { remoteDigest } from '../src/registry.js';
import { cleanChannel, deliver } from '../src/notify.js';
import { buildMessage, sendMail } from '../src/smtp.js';

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'sm-sec-'));

test('S1: Stackmoor’s own project names are not stack names', () => {
  for (const n of ['stackmoor', 'stackmoor-caddy', 'stackmoor-newt', 'stackmoor-vpn-home']) {
    assert.equal(isReservedName(n), true, n);
    assert.equal(isStackName(n), false, n);
  }
  for (const n of ['nextcloud', 'my-stackmoor', 'stackmoor_old', 'stackmoorx']) assert.equal(isStackName(n), true, n);
  assert.equal(isStackName('../etc'), false);
  assert.equal(snapshotStack(['stack:stackmoor']), false);
  assert.equal(snapshotStack(['stack:nextcloud']), 'nextcloud');
});

test('S2: atomic writes never follow a planted link, links must stay in the folder', () => {
  const dir = tmp();
  const outside = path.join(tmp(), 'victim.txt');
  fs.writeFileSync(outside, 'keep me');
  // An old-style fixed temp name planted as a link changes nothing now.
  fs.symlinkSync(outside, path.join(dir, `compose.yaml.tmp-${process.pid}`));
  writeFileAtomic(path.join(dir, 'compose.yaml'), 'services: {}\n');
  assert.equal(fs.readFileSync(outside, 'utf8'), 'keep me');
  assert.equal(fs.readFileSync(path.join(dir, 'compose.yaml'), 'utf8'), 'services: {}\n');
  assert.equal(fs.readdirSync(dir).filter((f) => f.includes('.tmp-') && !f.startsWith('compose.yaml.tmp-')).length, 0);

  fs.symlinkSync(outside, path.join(dir, '.env'));
  assert.equal(staysInside(dir, path.join(dir, '.env')), false);
  fs.writeFileSync(path.join(dir, 'real.yaml'), 'x');
  fs.symlinkSync(path.join(dir, 'real.yaml'), path.join(dir, 'linked.yaml'));
  assert.equal(staysInside(dir, path.join(dir, 'linked.yaml')), true);
  fs.symlinkSync('/nonexistent-dir/x', path.join(dir, 'dangling'));
  assert.equal(staysInside(dir, path.join(dir, 'dangling')), false);
  assert.equal(staysInside(dir, path.join(dir, 'not-there-yet')), true);
});

test('S5: database only for the owner, sessions stored as a hash', () => {
  const file = path.join(tmp(), 'panel.db');
  const db = openDb(file);
  assert.equal(fs.statSync(file).mode & 0o777, 0o600);
  db.prepare("INSERT INTO users(username, password_hash) VALUES ('admin', 'x')").run();
  let cookie = '';
  const res = { setHeader: (_k, v) => { cookie = v.split(';')[0]; } };
  createSession(db, 1, { secure: false }, res);
  const raw = cookie.split('=')[1];
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM sessions WHERE id = ?').get(raw).n, 0);
  const req = { headers: { cookie } };
  sessionMiddleware(db)(req, {}, () => {});
  assert.equal(req.user?.username, 'admin');
  destroySession(db, req, res);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM sessions').get().n, 0);
});

test('D1: a broken cookie does not break the request', () => {
  const db = openDb(path.join(tmp(), 'panel.db'));
  const req = { headers: { cookie: 'other=%E0%A4%A; sm_session=abc' } };
  assert.doesNotThrow(() => sessionMiddleware(db)(req, {}, () => {}));
  assert.equal(req.user, null);
});

test('D2: no line breaks in the e-mail sender', async () => {
  const base = { type: 'email', host: 'smtp.example.com', to: 'a@example.com' };
  assert.throws(() => cleanChannel({ ...base, from: 'X\r\nBcc: evil@example.com\r\nY <a@example.com>' }), { key: 'nt.badFrom' });
  assert.doesNotThrow(() => cleanChannel({ ...base, from: 'Stackmoor <panel@example.com>' }));
  await assert.rejects(sendMail({ host: 'smtp.example.com', from: 'X\nBcc: e@example.com <a@example.com>', to: 'a@example.com', subject: 's', text: 't' }), /line break/);
  assert.match(buildMessage({ from: 'panel@example.com', to: ['a@example.com'], subject: 's', text: 't' }), /^From: panel@example\.com\r?\n/m);
});

test('D10: a registry that refuses HEAD gets a GET with the token', async () => {
  const realFetch = globalThis.fetch;
  const calls = [];
  globalThis.fetch = async (url, opts = {}) => {
    const u = String(url);
    const method = opts.method || 'GET';
    calls.push(`${method} ${opts.headers?.Authorization || '-'}`);
    if (u.startsWith('https://auth.example.com/token')) return new Response(JSON.stringify({ token: 'T' }), { status: 200 });
    if (opts.headers?.Authorization !== 'Bearer T') {
      return new Response(null, { status: 401, headers: { 'www-authenticate': 'Bearer realm="https://auth.example.com/token",service="registry.example.com"' } });
    }
    if (method === 'HEAD') return new Response(null, { status: 405 });
    return new Response('{}', { status: 200, headers: { 'docker-content-digest': 'sha256:abc' } });
  };
  try {
    assert.equal(await remoteDigest('registry.example.com/team/app:1'), 'sha256:abc');
    assert.deepEqual(calls.slice(-2), ['HEAD Bearer T', 'GET Bearer T']);
  } finally {
    globalThis.fetch = realFetch;
  }
});

test('D5: a proxy can’t point at Caddy, Stackmoor or link-local addresses', async () => {
  const { cleanProxy, isBlockedHost } = await import('../src/proxies.js');
  for (const h of ['localhost', 'app.localhost', '127.0.0.1', '127.1.2.3', '0.0.0.0', '169.254.169.254', '::1', 'fe80::1', '::ffff:127.0.0.1', 'stackmoor', 'stackmoor-caddy', 'stackmoor-newt']) {
    assert.equal(isBlockedHost(h), true, h);
  }
  for (const h of ['192.168.1.10', '10.0.0.5', 'nas.lan', 'host.docker.internal', 'fd00::5', 'my-stackmoor.lan']) assert.equal(isBlockedHost(h), false, h);
  assert.throws(() => cleanProxy({ name: 'a', subdomain: 'a', host: 'localhost', port: 2019 }), (e) => e.key === 'proxy.blockedHost');
  assert.equal(cleanProxy({ name: 'a', subdomain: 'a', host: 'host.docker.internal', port: 8080 }).host, 'host.docker.internal');
});

test('D6: Pangolin only over https', async () => {
  const { cleanConfig } = await import('../src/pangolin.js');
  const base = { orgId: 'home', apiKey: 'k' };
  assert.throws(() => cleanConfig({ ...base, endpoint: 'http://pangolin.example.com', apiUrl: 'https://api.example.com' }), { key: 'pg.needsHttps' });
  assert.throws(() => cleanConfig({ ...base, endpoint: 'https://pangolin.example.com', apiUrl: 'http://api.example.com' }), { key: 'pg.needsHttps' });
  assert.equal(cleanConfig({ ...base, endpoint: 'https://pangolin.example.com', apiUrl: 'https://api.example.com' }).apiUrl, 'https://api.example.com/v1');
});

test('D9: webhook and ntfy don’t follow redirects or show the answer', async () => {
  const msg = { level: 'info', title: 't', body: 'b', server: 's', when: 'w' };
  const seen = [];
  const fetchFn = (status, text, headers = {}) => async (url, opts) => {
    seen.push(opts.redirect);
    return new Response(text, { status, headers });
  };
  const hook = { type: 'webhook', config: {}, secrets: { url: 'https://hook.example.com' } };
  await assert.rejects(deliver(hook, msg, { fetchFn: fetchFn(302, null, { location: 'http://192.168.1.1/' }) }), /HTTP 302 \(redirect not followed\)/);
  await assert.rejects(deliver(hook, msg, { fetchFn: fetchFn(500, 'secret page') }), (e) => e.message === 'HTTP 500');
  const ntfy = { type: 'ntfy', config: { server: 'https://ntfy.example.com', topic: 'x' }, secrets: {} };
  await assert.rejects(deliver(ntfy, msg, { fetchFn: fetchFn(404, 'internal') }), (e) => e.message === 'HTTP 404');
  // Telegram is a fixed service: its error text helps (e.g. "chat not found").
  const tg = { type: 'telegram', config: { chatId: '1' }, secrets: { token: '1:x' } };
  await assert.rejects(deliver(tg, msg, { fetchFn: fetchFn(400, 'chat not found') }), /HTTP 400: chat not found/);
  assert.ok(seen.every((r) => r === 'manual'));
});

test('D9: the registry’s token address must be https, its answer small, redirects only to https', async () => {
  const realFetch = globalThis.fetch;
  const challenge = (realm) => new Response(null, { status: 401, headers: { 'www-authenticate': `Bearer realm="${realm}",service="registry.example.com"` } });
  try {
    let tokenAsked = false;
    globalThis.fetch = async (url) => {
      if (String(url).startsWith('http://')) { tokenAsked = true; return new Response('{"token":"T"}'); }
      return challenge('http://192.168.1.1/token');
    };
    assert.equal(await remoteDigest('registry.example.com/team/app:1'), null);
    assert.equal(tokenAsked, false);

    globalThis.fetch = async (url) => {
      if (String(url).startsWith('https://auth.example.com/')) return new Response(JSON.stringify({ token: 'x'.repeat(70000) }));
      return challenge('https://auth.example.com/token');
    };
    assert.equal(await remoteDigest('registry.example.com/team/app:1'), null);

    const calls = [];
    globalThis.fetch = async (url, opts = {}) => {
      calls.push(`${url} ${opts.headers?.Authorization || '-'}`);
      return new Response(null, { status: 307, headers: { location: 'http://192.168.1.1/v2/x' } });
    };
    assert.equal(await remoteDigest('registry.example.com/team/app:1'), null);
    assert.equal(calls.length, 1);

    // A redirect to https on another host works, without the token.
    calls.length = 0;
    globalThis.fetch = async (url, opts = {}) => {
      const u = String(url);
      calls.push(`${new URL(u).host} ${opts.headers?.Authorization || '-'}`);
      if (u.startsWith('https://auth.example.com/')) return new Response('{"token":"T"}');
      if (u.startsWith('https://cdn.example.com/')) return new Response(null, { status: 200, headers: { 'docker-content-digest': 'sha256:cdn' } });
      if (opts.headers?.Authorization !== 'Bearer T') return challenge('https://auth.example.com/token');
      return new Response(null, { status: 307, headers: { location: 'https://cdn.example.com/m' } });
    };
    assert.equal(await remoteDigest('registry.example.com/team/app:1'), 'sha256:cdn');
    assert.equal(calls.at(-1), 'cdn.example.com -');
  } finally {
    globalThis.fetch = realFetch;
  }
});
