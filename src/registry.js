// Reads the current digest of an image tag straight from its registry (Docker Hub, GHCR,
// lscr.io, quay.io, ...) using the standard Registry v2 API. HEAD requests do not count
// against Docker Hub pull limits. Private registries are read with the logins saved in
// Settings (src/registries.js); without a login they are skipped.
import { UserError } from './errors.js';

let credentialsFor = () => null;
/** fn(registry) -> { user, token } | null, e.g. registries.credentialsFor. */
export function useCredentials(fn) {
  credentialsFor = typeof fn === 'function' ? fn : () => null;
}
const basic = (c) => `Basic ${Buffer.from(`${c.user}:${c.token}`).toString('base64')}`;

const ACCEPT = [
  'application/vnd.oci.image.index.v1+json',
  'application/vnd.docker.distribution.manifest.list.v2+json',
  'application/vnd.docker.distribution.manifest.v2+json',
  'application/vnd.oci.image.manifest.v1+json',
].join(', ');

/** "nginx:alpine" -> { registry: 'docker.io', repo: 'library/nginx', tag: 'alpine', key: 'docker.io/library/nginx' } */
export function parseImageRef(ref) {
  let name = String(ref || '').trim();
  if (!name) return null;
  if (name.includes('@')) return { pinned: true, ref: name };

  let tag = 'latest';
  const slash = name.lastIndexOf('/');
  const colon = name.lastIndexOf(':');
  if (colon > slash) {
    tag = name.slice(colon + 1);
    name = name.slice(0, colon);
  }

  const parts = name.split('/');
  let registry = 'docker.io';
  if (parts.length > 1 && (parts[0].includes('.') || parts[0].includes(':') || parts[0] === 'localhost')) {
    registry = parts.shift();
  }
  if (registry === 'index.docker.io' || registry === 'registry-1.docker.io') registry = 'docker.io';
  let repo = parts.join('/');
  if (registry === 'docker.io' && !repo.includes('/')) repo = `library/${repo}`;
  return { registry, repo, tag, key: `${registry}/${repo}`.toLowerCase() };
}

const apiHost = (registry) => (registry === 'docker.io' ? 'registry-1.docker.io' : registry);

/** Bearer realm="https://auth.docker.io/token",service="registry.docker.io",scope="..." */
export function parseChallenge(header) {
  const h = String(header || '');
  if (!/^bearer\s/i.test(h)) return null;
  const out = {};
  for (const m of h.matchAll(/(\w+)="([^"]*)"/g)) out[m[1].toLowerCase()] = m[2];
  return out.realm ? out : null;
}

const MAX_REDIRECTS = 3;
const MAX_TOKEN_BYTES = 64 * 1024;

// Redirects are followed by hand: only to https, at most a few, and the token is not sent
// to another host. A registry's answer could otherwise lead the panel to http addresses.
async function request(url, headers, method = 'HEAD') {
  let u = new URL(url);
  let h = headers;
  for (let i = 0; ; i++) {
    const res = await fetch(u, { method, headers: h, redirect: 'manual', signal: AbortSignal.timeout(15000) });
    const loc = res.status >= 300 && res.status < 400 ? res.headers.get('location') : null;
    if (!loc) return res;
    await res.body?.cancel().catch(() => {});
    const next = new URL(loc, u);
    if (next.protocol !== 'https:' || i >= MAX_REDIRECTS) throw new Error('redirect refused');
    if (next.origin !== u.origin) {
      const { Authorization, ...rest } = h;
      h = rest;
    }
    u = next;
  }
}

/** Reads a JSON body of at most `max` bytes (a token answer is small). */
export async function readJsonLimited(res, max = MAX_TOKEN_BYTES) {
  if (Number(res.headers.get('content-length')) > max) throw new Error('response too large');
  const reader = res.body?.getReader();
  if (!reader) return {};
  const chunks = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.length;
    if (size > max) {
      await reader.cancel().catch(() => {});
      throw new Error('response too large');
    }
    chunks.push(value);
  }
  return JSON.parse(Buffer.concat(chunks).toString('utf8'));
}

/**
 * A token from the address the registry named in its 401 answer. That address comes from the
 * registry: only https, no redirects, a small answer. With a login it is sent as Basic auth,
 * the way `docker login` does it.
 */
async function bearerToken(ch, scope, creds) {
  if (!ch) return null;
  const t = new URL(ch.realm);
  if (t.protocol !== 'https:') return null;
  if (ch.service) t.searchParams.set('service', ch.service);
  if (scope) t.searchParams.set('scope', ch.scope || scope);
  if (creds) t.searchParams.set('account', creds.user);
  const tokenRes = await fetch(t, {
    headers: creds ? { Authorization: basic(creds) } : {},
    redirect: 'manual',
    signal: AbortSignal.timeout(15000),
  });
  if (!tokenRes.ok) {
    await tokenRes.body?.cancel().catch(() => {});
    if (creds && (tokenRes.status === 401 || tokenRes.status === 403)) throw new UserError('reg.badLogin');
    return null;
  }
  const body = await readJsonLimited(tokenRes);
  return body.token || body.access_token || null;
}

/**
 * "Check login" in Settings: asks the registry's /v2/ with the login, as `docker login` does.
 * Resolves when the login works; throws a UserError (reg.badLogin, reg.unreachable) otherwise.
 */
export async function checkLogin({ host, user, token }) {
  const creds = { user, token };
  const url = `https://${apiHost(host)}/v2/`;
  let res;
  try {
    res = await request(url, {}, 'GET');
  } catch {
    throw new UserError('reg.unreachable', { host });
  }
  await res.body?.cancel().catch(() => {});
  if (res.status !== 401) {
    if (res.ok) return true; // open registry: nothing to log in to, pulls work anyway
    throw new UserError('reg.unreachable', { host });
  }
  const auth = res.headers.get('www-authenticate');
  try {
    if (/^basic\b/i.test(String(auth))) {
      const r = await request(url, { Authorization: basic(creds) }, 'GET');
      await r.body?.cancel().catch(() => {});
      if (r.ok) return true;
      if (r.status === 401 || r.status === 403) throw new UserError('reg.badLogin');
      throw new UserError('reg.unreachable', { host });
    }
    const ch = parseChallenge(auth);
    if (!ch) throw new UserError('reg.unreachable', { host });
    if (new URL(ch.realm).protocol !== 'https:') throw new UserError('reg.notHttps', { host });
    if (await bearerToken(ch, '', creds)) return true;
    throw new UserError('reg.unreachable', { host });
  } catch (err) {
    if (err instanceof UserError) throw err;
    throw new UserError('reg.unreachable', { host });
  }
}

/** Remote digest for an image tag, or null if it can't be read (private, offline, unknown). */
export async function remoteDigest(ref) {
  const img = parseImageRef(ref);
  if (!img || img.pinned) return null;
  const url = `https://${apiHost(img.registry)}/v2/${img.repo}/manifests/${img.tag}`;
  let headers = { Accept: ACCEPT };
  let method = 'HEAD';
  // Some registries refuse HEAD (405): the same request as GET, with the same headers.
  const send = async () => {
    let r = await request(url, headers, method);
    if (r.status === 405 && method === 'HEAD') {
      await r.body?.cancel().catch(() => {});
      method = 'GET';
      r = await request(url, headers, method);
    }
    return r;
  };

  try {
    let res = await send();
    if (res.status === 401) {
      await res.body?.cancel().catch(() => {});
      const creds = credentialsFor(img.registry);
      const auth = res.headers.get('www-authenticate');
      if (creds && /^basic\b/i.test(String(auth))) {
        // A registry with a plain password (e.g. registry:2 with htpasswd on the LAN).
        headers = { ...headers, Authorization: basic(creds) };
      } else {
        const token = await bearerToken(parseChallenge(auth), `repository:${img.repo}:pull`, creds);
        if (!token) return null;
        headers = { ...headers, Authorization: `Bearer ${token}` };
      }
      res = await send();
    }
    // Only the header is needed: the manifest itself (after a GET) is not read.
    await res.body?.cancel().catch(() => {});
    if (!res.ok) return null;
    return res.headers.get('docker-content-digest');
  } catch {
    return null;
  }
}

/** Digests from `docker image inspect` RepoDigests that belong to the same repository. */
export function localDigests(ref, repoDigests) {
  const img = parseImageRef(ref);
  if (!img || img.pinned) return [];
  return (repoDigests || [])
    .map((d) => {
      const [name, digest] = String(d).split('@');
      const p = parseImageRef(name);
      return p && p.key === img.key ? digest : null;
    })
    .filter(Boolean);
}
