import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { openDb, getState } from '../src/db.js';
import { initSecrets } from '../src/secrets.js';
import { cleanRegistry, normalizeHost, dockerConfig, createRegistries, initRegistries } from '../src/registries.js';
import { remoteDigest, checkLogin, useCredentials } from '../src/registry.js';
import { UserError } from '../src/errors.js';

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'sm-reg-'));
initSecrets(tmp());
const TOKEN = 'ghp_fakeTokenForTests1234';

test('registry logins from the form are checked; a masked token keeps the saved one', () => {
  assert.equal(normalizeHost('https://GHCR.io/'), 'ghcr.io');
  assert.equal(normalizeHost('index.docker.io'), 'docker.io');
  assert.equal(normalizeHost('https://registry-1.docker.io/v2/'), 'docker.io');
  assert.throws(() => cleanRegistry({ host: 'ghcr.io/team', user: 'a', token: 'x' }), { key: 'reg.badHost' });
  assert.throws(() => cleanRegistry({ host: 'reg.example.com:99999', user: 'a', token: 'x' }), { key: 'reg.badHost' });
  assert.throws(() => cleanRegistry({ host: 'ghcr.io', user: 'a b', token: 'x' }), { key: 'reg.badUser' });
  assert.throws(() => cleanRegistry({ host: 'ghcr.io', user: 'a:b', token: 'x' }), { key: 'reg.badUser' });
  assert.throws(() => cleanRegistry({ host: 'ghcr.io', user: 'a' }), { key: 'reg.missingToken' });
  assert.throws(() => cleanRegistry({ host: 'ghcr.io', user: 'a', token: 'x\ny' }), { key: 'reg.badToken' });
  const r = cleanRegistry({ host: 'registry.example.com:5000', user: 'me', token: TOKEN });
  assert.deepEqual(r, { host: 'registry.example.com:5000', user: 'me', token: TOKEN });
  assert.equal(cleanRegistry({ user: 'me2', token: '••••••1234' }, r).token, TOKEN);
});

test('Docker config: Docker Hub under its own key, user:token in base64', () => {
  const c = dockerConfig([{ host: 'docker.io', user: 'u', token: 't' }, { host: 'ghcr.io', user: 'me', token: TOKEN }]);
  assert.deepEqual(Object.keys(c.auths), ['https://index.docker.io/v1/', 'ghcr.io']);
  assert.equal(Buffer.from(c.auths['ghcr.io'].auth, 'base64').toString(), `me:${TOKEN}`);
});

test('saved logins: encrypted in the database, config.json 600, masked on the page', async () => {
  const dir = tmp();
  const db = openDb(':memory:');
  const checked = [];
  const regs = createRegistries({ db, dataDir: dir, check: async (r) => { checked.push(r); if (r.token === 'bad') throw new UserError('reg.badLogin'); } });
  regs.writeConfig();
  const file = path.join(dir, 'docker', 'config.json');
  assert.deepEqual(JSON.parse(fs.readFileSync(file, 'utf8')), { auths: {} });
  assert.equal(fs.statSync(file).mode & 0o777, 0o600);
  assert.equal(fs.statSync(path.join(dir, 'docker')).mode & 0o777, 0o700);

  const list = regs.save({ host: 'https://ghcr.io', user: 'me', token: TOKEN });
  assert.deepEqual(list, [{ host: 'ghcr.io', user: 'me', token: '••••••1234', checkedAt: null, ok: null }]);
  assert.ok(!JSON.stringify(getState(db, 'registries')).includes(TOKEN));
  assert.equal(Buffer.from(JSON.parse(fs.readFileSync(file, 'utf8')).auths['ghcr.io'].auth, 'base64').toString(), `me:${TOKEN}`);
  assert.deepEqual(regs.credentialsFor('ghcr.io'), { user: 'me', token: TOKEN });
  assert.equal(regs.credentialsFor('docker.io'), null);
  assert.throws(() => regs.save({ host: 'ghcr.io', user: 'x', token: 'y' }), { key: 'reg.exists' });

  // Check a saved login: marked on the list. A refused one is marked too.
  await regs.test({ host: 'ghcr.io' });
  assert.equal(checked.at(-1).token, TOKEN);
  assert.equal(regs.list()[0].ok, true);
  regs.save({ user: 'me', token: 'bad' }, 'ghcr.io');
  await assert.rejects(regs.test({ host: 'ghcr.io' }), { key: 'reg.badLogin' });
  assert.equal(regs.list()[0].ok, false);
  // Checking the form before saving doesn't change the saved login.
  await regs.test({ host: 'ghcr.io', user: 'me', token: TOKEN });
  assert.equal(regs.list()[0].ok, false);

  regs.save({ host: 'registry.example.com', user: 'me', token: '••••••' }, 'ghcr.io');
  assert.deepEqual(regs.list().map((r) => r.host), ['registry.example.com']);
  regs.remove('registry.example.com');
  assert.deepEqual(regs.list(), []);
  assert.deepEqual(JSON.parse(fs.readFileSync(file, 'utf8')), { auths: {} });
  assert.throws(() => regs.remove('ghcr.io'), { key: 'reg.notFound' });
});

test('update check reads a private image with the saved login', async () => {
  const realFetch = globalThis.fetch;
  const db = openDb(':memory:');
  const regs = initRegistries({ db, dataDir: tmp() });
  regs.save({ host: 'ghcr.io', user: 'me', token: TOKEN });
  const basic = `Basic ${Buffer.from(`me:${TOKEN}`).toString('base64')}`;
  const seen = [];
  globalThis.fetch = async (url, opts = {}) => {
    const u = new URL(String(url));
    seen.push(`${u.pathname} ${opts.headers?.Authorization || '-'}`);
    if (u.pathname === '/token') {
      if (opts.headers?.Authorization !== basic) return new Response('{}', { status: 401 });
      assert.equal(u.searchParams.get('scope'), 'repository:me/app:pull');
      assert.equal(u.searchParams.get('account'), 'me');
      return new Response(JSON.stringify({ token: 'T' }));
    }
    if (opts.headers?.Authorization === 'Bearer T') return new Response(null, { status: 200, headers: { 'docker-content-digest': 'sha256:priv' } });
    return new Response(null, { status: 401, headers: { 'www-authenticate': 'Bearer realm="https://ghcr.io/token",service="ghcr.io"' } });
  };
  try {
    assert.equal(await remoteDigest('ghcr.io/me/app:1'), 'sha256:priv');
    // Without a login the token request goes without one (and the image stays unknown).
    regs.remove('ghcr.io');
    assert.equal(await remoteDigest('ghcr.io/me/app:1'), null);
    assert.equal(seen.at(-1), '/token -');

    // A registry with a plain password on the LAN.
    regs.save({ host: 'registry.example.com:5000', user: 'me', token: TOKEN });
    globalThis.fetch = async (url, opts = {}) => (opts.headers?.Authorization === basic
      ? new Response(null, { status: 200, headers: { 'docker-content-digest': 'sha256:lan' } })
      : new Response(null, { status: 401, headers: { 'www-authenticate': 'Basic realm="Registry"' } }));
    assert.equal(await remoteDigest('registry.example.com:5000/team/app:1'), 'sha256:lan');
  } finally {
    globalThis.fetch = realFetch;
    useCredentials(null);
  }
});

test('"Check login" asks /v2/ like docker login: works, refused, unreachable, not https', async () => {
  const realFetch = globalThis.fetch;
  const login = { host: 'docker.io', user: 'me', token: TOKEN };
  const basic = `Basic ${Buffer.from(`me:${TOKEN}`).toString('base64')}`;
  const hub = (realm = 'https://auth.docker.io/token') => async (url, opts = {}) => {
    const u = new URL(String(url));
    if (u.host === 'registry-1.docker.io') return new Response(null, { status: 401, headers: { 'www-authenticate': `Bearer realm="${realm}",service="registry.docker.io"` } });
    return opts.headers?.Authorization === basic ? new Response('{"token":"T"}') : new Response('{}', { status: 401 });
  };
  try {
    globalThis.fetch = hub();
    assert.equal(await checkLogin(login), true);
    await assert.rejects(checkLogin({ ...login, token: 'wrong' }), { key: 'reg.badLogin' });
    globalThis.fetch = hub('http://auth.example.com/token');
    await assert.rejects(checkLogin(login), { key: 'reg.notHttps' });
    globalThis.fetch = async () => { throw new Error('ECONNREFUSED'); };
    await assert.rejects(checkLogin(login), { key: 'reg.unreachable' });
    globalThis.fetch = async (url, opts = {}) => (opts.headers?.Authorization === basic
      ? new Response('{}') : new Response(null, { status: 401, headers: { 'www-authenticate': 'Basic realm="x"' } }));
    assert.equal(await checkLogin({ ...login, host: 'registry.example.com' }), true);
    await assert.rejects(checkLogin({ ...login, host: 'registry.example.com', token: 'no' }), { key: 'reg.badLogin' });
  } finally {
    globalThis.fetch = realFetch;
  }
});
