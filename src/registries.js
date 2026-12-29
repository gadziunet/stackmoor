// Logins to private image registries (GHCR, Docker Hub, GitLab, a registry on the LAN, ...).
// The token is stored encrypted, like DNS keys. For `docker compose pull/up` the panel writes
// its own Docker config (config.json, mode 600, in a folder only the panel can read) and points
// DOCKER_CONFIG at it, so the stacks' compose.yaml files stay as they are. The update check
// (src/registry.js) uses the same logins. The token never goes on a command line or in a log.
import fs from 'node:fs';
import path from 'node:path';
import { getState, setState } from './db.js';
import { UserError } from './errors.js';
import { encrypt, decrypt, mask } from './secrets.js';
import { writeFileAtomic } from './safe-write.js';
import { setDockerConfig } from './docker.js';
import { checkLogin, useCredentials } from './registry.js';

const str = (v) => String(v ?? '').trim();
const isMasked = (v) => str(v).startsWith('••••••');
const HOST_RE = /^(?=.{1,253}(:|$))[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)*(:\d{1,5})?$/;
const USER_RE = /^[^\s:]{1,200}$/;
const DOCKER_HUB = new Set(['docker.io', 'index.docker.io', 'registry-1.docker.io', 'hub.docker.com', 'registry.hub.docker.com']);

/** "https://GHCR.io/" -> "ghcr.io"; Docker Hub's other names -> "docker.io". */
export function normalizeHost(value) {
  let h = str(value).toLowerCase().replace(/^https?:\/\//, '').replace(/\/+$/, '');
  if (h.endsWith('/v1') || h.endsWith('/v2')) h = h.slice(0, -3);
  if (DOCKER_HUB.has(h)) return 'docker.io';
  return h;
}

/** The key Docker itself uses for a registry in config.json. */
export const dockerConfigKey = (host) => (host === 'docker.io' ? 'https://index.docker.io/v1/' : host);

/** Checks a login from the form. An empty or masked token keeps the saved one. */
export function cleanRegistry(body = {}, old = null) {
  const host = normalizeHost(body.host ?? old?.host);
  const user = str(body.user ?? old?.user);
  const token = body.token === undefined || str(body.token) === '' || isMasked(body.token) ? old?.token || '' : str(body.token);
  if (!HOST_RE.test(host)) throw new UserError('reg.badHost');
  const port = host.match(/:(\d+)$/)?.[1];
  if (port && (Number(port) < 1 || Number(port) > 65535)) throw new UserError('reg.badHost');
  if (!USER_RE.test(user)) throw new UserError('reg.badUser');
  if (!token) throw new UserError('reg.missingToken');
  if (/[\r\n]/.test(token) || token.length > 4096) throw new UserError('reg.badToken');
  return { host, user, token };
}

/** config.json for Docker: only the logins, nothing else. */
export function dockerConfig(list) {
  const auths = {};
  for (const r of list) auths[dockerConfigKey(r.host)] = { auth: Buffer.from(`${r.user}:${r.token}`).toString('base64') };
  return { auths };
}

export function createRegistries({ db, dataDir, check = checkLogin }) {
  const dir = path.join(dataDir, 'docker');

  const load = () => getState(db, 'registries', []).map((x) => ({ ...x, ...(decrypt(x.secret) || { token: '' }) }));
  const store = (list) => {
    setState(db, 'registries', list.map(({ host, user, token, checkedAt, ok }) => ({ host, user, checkedAt, ok, secret: encrypt({ token }) })));
    writeConfig(list);
  };

  /** Writes the panel's own Docker config and points every `docker` call at it. */
  function writeConfig(list = load()) {
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    try { fs.chmodSync(dir, 0o700); } catch { /* e.g. a read-only mount */ }
    writeFileAtomic(path.join(dir, 'config.json'), JSON.stringify(dockerConfig(list.filter((r) => r.token)), null, 2) + '\n', 0o600);
    setDockerConfig(dir);
  }

  /** Logins for the page: the token only as a mask. */
  function list() {
    return load().map((r) => ({ host: r.host, user: r.user, token: mask(r.token), checkedAt: r.checkedAt || null, ok: r.ok ?? null }));
  }

  /** Adds a login, or changes the one for `oldHost`. */
  function save(body, oldHost = null) {
    const all = load();
    const old = oldHost ? all.find((r) => r.host === normalizeHost(oldHost)) : null;
    if (oldHost && !old) throw new UserError('reg.notFound', {}, 404);
    const r = cleanRegistry(body, old);
    if (all.some((x) => x.host === r.host && x !== old)) throw new UserError('reg.exists', { host: r.host });
    store([...all.filter((x) => x !== old), { ...r, checkedAt: null, ok: null }].sort((a, b) => a.host.localeCompare(b.host)));
    return list();
  }

  function remove(host) {
    const h = normalizeHost(host);
    const all = load();
    if (!all.some((r) => r.host === h)) throw new UserError('reg.notFound', {}, 404);
    store(all.filter((r) => r.host !== h));
    return list();
  }

  /** "Check login": a saved login (by host), or the one in the form before it is saved. */
  async function test(body = {}) {
    const all = load();
    const saved = all.find((r) => r.host === normalizeHost(body.oldHost || body.host));
    const r = cleanRegistry(body, saved || null);
    const same = saved && saved.host === r.host && saved.user === r.user && saved.token === r.token;
    const mark = (ok) => {
      if (!same) return;
      saved.checkedAt = new Date().toISOString();
      saved.ok = ok;
      store(all);
    };
    try {
      await check(r);
    } catch (err) {
      if (err instanceof UserError && err.key === 'reg.badLogin') mark(false);
      throw err;
    }
    mark(true);
    return { ok: true, host: r.host };
  }

  /** Login for a registry host (for the update check), or null. */
  function credentialsFor(registry) {
    const r = load().find((x) => x.host === normalizeHost(registry));
    return r?.token ? { user: r.user, token: r.token } : null;
  }

  return { list, save, remove, test, credentialsFor, writeConfig };
}

/** Called once at start: writes the Docker config and hands the logins to the update check. */
export function initRegistries(opts) {
  const registries = createRegistries(opts);
  registries.writeConfig();
  useCredentials(registries.credentialsFor);
  return registries;
}
