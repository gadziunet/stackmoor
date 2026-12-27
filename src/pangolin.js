// Pangolin: public addresses for stacks, next to the local domain. Stackmoor talks to
// Pangolin's Integration API: it creates its own site, runs the site's tunnel client (Newt)
// as a container on the shared network, and creates one resource + target per address.
// Routes used (they exist in both older and newer Pangolin versions):
//   GET  /org/{orgId}/domains            GET /org/{orgId}/pick-site-defaults
//   PUT  /org/{orgId}/site               GET/DELETE /site/{siteId}
//   PUT  /org/{orgId}/resource           POST/DELETE /resource/{id}
//   PUT  /resource/{id}/target           POST /target/{id}   GET /resource/{id}/targets
import fs from 'node:fs';
import path from 'node:path';
import { stringify } from 'yaml';
import { docker } from './docker.js';
import { getState, setState } from './db.js';
import { UserError } from './errors.js';
import { encrypt, decrypt, mask } from './secrets.js';
import { NETWORK, TUNNEL_NETWORK, TUNNEL_HOST, TUNNEL_PORT } from './domains.js';

export const NEWT = 'stackmoor-newt';
export const NEWT_IMAGE = process.env.STACKMOOR_NEWT_IMAGE || 'fosrl/newt:latest';
const SUB_RE = /^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?$/;
// Values that come back from Pangolin's API and go into files, URLs or Caddy's config.
const TOKEN_RE = /^[A-Za-z0-9._-]{1,200}$/;
const HOST_RE = /^(?=.{1,253}$)([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z0-9-]{2,63}$/;
function fromPangolin(field, value, ok) {
  if (!ok(value)) throw new UserError('pg.badReply', { field });
  return value;
}
const isId = (v) => Number.isInteger(v) && v > 0;
const str = (v) => String(v ?? '').trim();
const isUrl = (v) => { try { return ['http:', 'https:'].includes(new URL(v).protocol); } catch { return false; } };

/** Checks the connection settings from the form. Empty or masked key keeps the saved one. */
export function cleanConfig(body = {}, old = {}) {
  const rawEndpoint = str(body.endpoint ?? old.endpoint);
  const rawApi = str(body.apiUrl ?? old.apiUrl);
  // No control characters or spaces (the address goes into Newt's .env file).
  if (!isUrl(rawEndpoint) || /[\s\x00-\x1f$"'`\\]/.test(rawEndpoint)) throw new UserError('pg.badEndpoint');
  if (!isUrl(rawApi) || /[\s\x00-\x1f$"'`\\]/.test(rawApi)) throw new UserError('pg.badApiUrl');
  // The API key (and through Newt the site's secret) go to these addresses: https only.
  if (new URL(rawEndpoint).protocol !== 'https:' || new URL(rawApi).protocol !== 'https:') throw new UserError('pg.needsHttps');
  const endpoint = new URL(rawEndpoint).origin;
  const u = new URL(rawApi);
  let apiUrl = `${u.origin}${u.pathname.replace(/\/+$/, '')}`;
  if (!/\/v1$/.test(apiUrl)) apiUrl += '/v1';
  const orgId = str(body.orgId ?? old.orgId);
  const key = body.apiKey === undefined || str(body.apiKey) === '' || str(body.apiKey).startsWith('••••••') ? old.apiKey || '' : str(body.apiKey);
  if (!/^[\w.-]{1,64}$/.test(orgId)) throw new UserError('pg.badOrg');
  if (!key) throw new UserError('pg.badKey');
  return { endpoint, apiUrl, orgId, apiKey: key };
}

/** A small client for Pangolin's Integration API. Errors come back as UserError with Pangolin's message. */
export function pangolinApi({ apiUrl, apiKey }, fetchFn = fetch) {
  return async function call(method, pathname, body) {
    let res;
    try {
      res = await fetchFn(`${apiUrl}${pathname}`, {
        method,
        headers: { Authorization: `Bearer ${apiKey}`, Accept: 'application/json', ...(body ? { 'Content-Type': 'application/json' } : {}) },
        body: body ? JSON.stringify(body) : undefined,
        signal: AbortSignal.timeout(20000),
      });
    } catch (err) {
      throw new UserError('pg.unreachable', { error: err.cause?.code || err.message });
    }
    const data = await res.json().catch(() => null);
    if (!res.ok || data?.error === true || data?.success === false) {
      const message = data?.message || `HTTP ${res.status}`;
      if (res.status === 401 || res.status === 403) throw new UserError('pg.denied', { message });
      throw new UserError('pg.apiError', { message, status: res.status });
    }
    return data?.data ?? null;
  };
}

/** The address Pangolin gives a resource: subdomain + base domain (or the base domain itself). */
export const fullDomainOf = (subdomain, domain) => (subdomain ? `${subdomain}.${domain.baseDomain}` : domain.baseDomain);

export function createPangolin({ db, stacksDir, stacks, domains, proxies = null, fetchFn = fetch, run = docker }) {
  const dir = path.join(stacksDir, '.stackmoor', 'newt');

  // ---------- settings ----------

  function config() {
    const c = getState(db, 'pangolin.config', null);
    if (!c) return null;
    return { ...c, ...(decrypt(c.secrets) || {}) };
  }
  function saveState(c) {
    const { apiKey, newtSecret, ...rest } = c;
    setState(db, 'pangolin.config', { ...rest, secrets: encrypt({ apiKey, newtSecret }) });
  }
  const api = (c = config()) => {
    if (!c?.apiKey) throw new UserError('pg.notSet');
    return pangolinApi(c, fetchFn);
  };

  /** Settings for the page – no secrets. */
  function publicConfig() {
    const c = config();
    if (!c) return { configured: false };
    return {
      configured: true, endpoint: c.endpoint, apiUrl: c.apiUrl, orgId: c.orgId, apiKey: mask(c.apiKey),
      site: c.siteId ? { siteId: c.siteId, niceId: c.niceId || null, name: c.siteName || null } : null,
    };
  }

  async function listDomains(c = config()) {
    const data = await api(c)('GET', `/org/${encodeURIComponent(c.orgId)}/domains?limit=1000&offset=0`);
    return (data?.domains || []).map((d) => ({ domainId: d.domainId, baseDomain: d.baseDomain, type: d.type, verified: d.verified !== false }));
  }

  /** Saves the connection after checking it works (lists the organisation's domains). */
  async function saveConfig(body) {
    const old = config() || {};
    const c = { ...old, ...cleanConfig(body, old) };
    const found = await listDomains(c);
    saveState(c);
    return { ...publicConfig(), domains: found };
  }

  // ---------- this server as a Pangolin site (Newt) ----------

  const composeFile = () => path.join(dir, 'compose.yaml');
  const composeArgs = () => ['compose', '--ansi', 'never', '--progress', 'plain', '-p', NEWT, '--project-directory', dir, '-f', composeFile()];

  function writeNewtFiles(c) {
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    // The secret goes into .env (mode 600), not into compose.yaml.
    fs.writeFileSync(path.join(dir, '.env'), `PANGOLIN_ENDPOINT=${c.endpoint}\nNEWT_ID=${c.newtId}\nNEWT_SECRET=${c.newtSecret}\n`, { mode: 0o600 });
    fs.writeFileSync(composeFile(), stringify({
      name: NEWT,
      services: {
        newt: {
          image: NEWT_IMAGE,
          container_name: NEWT,
          restart: 'unless-stopped',
          environment: ['PANGOLIN_ENDPOINT=${PANGOLIN_ENDPOINT}', 'NEWT_ID=${NEWT_ID}', 'NEWT_SECRET=${NEWT_SECRET}'],
          // Apps with network_mode: host are reached through the server's address.
          extra_hosts: ['host.docker.internal:host-gateway'],
          // The shared network for stacks; the tunnel network (with Caddy only) for the panel and proxies.
          networks: [NETWORK, TUNNEL_NETWORK],
        },
      },
      networks: { [NETWORK]: { external: true, name: NETWORK }, [TUNNEL_NETWORK]: { external: true, name: TUNNEL_NETWORK } },
    }));
  }

  /** Creates the site in Pangolin (once) and starts Newt. Streams Docker's output to log(). */
  let connecting = null;
  function connect(log = () => {}, t = (k) => k) {
    // One at a time – two at once could create two sites.
    if (!connecting) connecting = doConnect(log, t).finally(() => { connecting = null; });
    return connecting;
  }
  async function doConnect(log, t) {
    const c = config();
    if (!c) throw new UserError('pg.notSet');
    const call = api(c);
    if (!c.siteId) {
      const org = encodeURIComponent(c.orgId);
      const d = await call('GET', `/org/${org}/pick-site-defaults`);
      // No "address": the suggested one isn't reserved – Pangolin picks a free one itself.
      const site = await call('PUT', `/org/${org}/site`, { name: 'Stackmoor', type: 'newt', newtId: d.newtId, secret: d.newtSecret });
      Object.assign(c, {
        siteId: fromPangolin('siteId', site.siteId, isId),
        niceId: site.niceId,
        siteName: site.name,
        // Both go into Newt's .env file: no line breaks or other characters that change it.
        newtId: fromPangolin('newtId', site.newtId || d.newtId, (v) => TOKEN_RE.test(String(v ?? ''))),
        newtSecret: fromPangolin('newtSecret', site.secret || d.newtSecret, (v) => TOKEN_RE.test(String(v ?? ''))),
      });
      saveState(c);
      log(`${t('pg.log.siteCreated', { name: site.name || 'Stackmoor' })}\n`);
    }
    await domains.ensureNetwork();
    writeNewtFiles(c);
    log(`$ docker compose -p ${NEWT} up -d\n`);
    const up = await run([...composeArgs(), 'up', '-d', '--pull', 'missing'], { onData: log });
    if (up.code !== 0) throw new UserError('step.exitCode', { code: up.code });
    await moveTunnelTargets().catch((err) => console.error(`Pangolin: moving the tunnel targets failed: ${err.message}`));
    return status();
  }

  /** Removes the site (and its resources) from Pangolin and stops Newt. */
  async function disconnect() {
    const c = config();
    if (!c) return;
    const gone = (err) => { if (err.vars?.status !== 404) throw err; };
    const affected = [...new Set(db.prepare("SELECT stack FROM pangolin_routes WHERE kind = 'stack'").all().map((r) => r.stack))];
    const tunnelled = Boolean(db.prepare("SELECT 1 FROM pangolin_routes WHERE kind != 'stack'").get());
    // Resources first, one by one: Pangolin's "deleteResources" option needs a logged-in
    // user and is refused for API keys.
    for (const r of db.prepare('SELECT * FROM pangolin_routes').all()) {
      await api(c)('DELETE', `/resource/${r.resource_id}`).catch(gone);
      db.prepare('DELETE FROM pangolin_routes WHERE id = ?').run(r.id);
    }
    if (c.siteId) await api(c)('DELETE', `/site/${c.siteId}`).catch(gone);
    if (fs.existsSync(composeFile())) await run([...composeArgs(), 'down']);
    db.prepare('DELETE FROM pangolin_routes').run();
    for (const s of affected) await domains.writeOverride(s).catch(() => {});
    if (tunnelled) await domains.reloadConfig().catch(() => {});
    setState(db, 'pangolin.config', null);
    setState(db, 'pangolin.tunnelMoved', false);
  }

  async function status() {
    const c = config();
    if (!c) return { configured: false };
    const ps = await run(['inspect', '--format', '{{.State.Status}}', NEWT]);
    const container = ps.code === 0 ? ps.stdout.trim() : 'missing';
    let online = null;
    let error = null;
    if (c.siteId) {
      try {
        const s = await api(c)('GET', `/site/${c.siteId}`);
        online = Boolean(s?.online);
      } catch (err) {
        error = err.key === 'pg.unreachable' || err.key === 'pg.denied' ? err : null;
        if (err.vars?.status === 404) online = null; // the site was removed in Pangolin
      }
    }
    return { configured: true, connected: Boolean(c.siteId), container, online, error: error ? { key: error.key, vars: error.vars } : null };
  }

  /** After the panel starts: Newt keeps running with restart: unless-stopped; recreate it if missing. */
  async function startAll() {
    const c = config();
    if (!c?.siteId || !c.newtSecret) return;
    const ps = await run(['inspect', '--format', '{{.State.Status}}', NEWT]);
    if (ps.code !== 0) await connect().catch(() => {});
    await moveTunnelTargets().catch((err) => console.error(`Pangolin: moving the tunnel targets failed: ${err.message}`));
  }

  /**
   * Since 0.19.4 the panel's and proxies' Pangolin targets point at TUNNEL_HOST on the tunnel
   * network (before: Caddy on the shared network). Once: Newt joins the tunnel network (without
   * a restart), every such target is changed, and only when all are done Caddy's tunnel port
   * stops answering the shared network (domains.js reads 'pangolin.tunnelMoved').
   */
  async function moveTunnelTargets() {
    if (getState(db, 'pangolin.tunnelMoved', false)) return;
    const c = config();
    const rows = db.prepare("SELECT * FROM pangolin_routes WHERE kind != 'stack'").all();
    if (c?.siteId) {
      await domains.ensureNetwork();
      writeNewtFiles(c); // a recreated Newt keeps the tunnel network
      const nets = await run(['inspect', '--format', '{{json .NetworkSettings.Networks}}', NEWT]);
      if (nets.code === 0 && !nets.stdout.includes(`"${TUNNEL_NETWORK}"`)) {
        const r = await run(['network', 'connect', TUNNEL_NETWORK, NEWT]);
        if (r.code !== 0) throw new Error(`docker network connect ${TUNNEL_NETWORK} ${NEWT}: ${r.output.trim()}`);
      }
    }
    for (const r of rows) {
      const call = api(c);
      let targetId = r.target_id;
      if (!targetId) {
        const list = await call('GET', `/resource/${r.resource_id}/targets`);
        targetId = (list?.targets || [])[0]?.targetId ?? null;
      }
      if (!targetId) throw new Error(`no target for resource ${r.resource_id}`);
      await call('POST', `/target/${targetId}`, { ip: TUNNEL_HOST, port: TUNNEL_PORT });
      db.prepare('UPDATE pangolin_routes SET target_id = ? WHERE id = ?').run(targetId, r.id);
    }
    setState(db, 'pangolin.tunnelMoved', true);
    if (rows.length) await domains.reloadConfig().catch(() => {});
  }

  // ---------- public addresses ----------

  const fromRow = (r) => ({
    id: r.id, kind: r.kind || 'stack', stack: r.stack, service: r.service, port: r.port, proxyId: r.proxy_id ?? null,
    domainId: r.domain_id, subdomain: r.subdomain, fullDomain: r.full_domain, sso: Boolean(r.sso), resourceId: r.resource_id,
  });
  const routes = (stack) => (stack
    ? db.prepare("SELECT * FROM pangolin_routes WHERE kind = 'stack' AND stack = ? ORDER BY full_domain").all(stack)
    : db.prepare('SELECT * FROM pangolin_routes ORDER BY full_domain').all()).map(fromRow);
  const proxyRoutes = (proxyId) => db.prepare("SELECT * FROM pangolin_routes WHERE kind = 'proxy' AND proxy_id = ? ORDER BY full_domain").all(proxyId).map(fromRow);
  const panelRoute = () => { const r = db.prepare("SELECT * FROM pangolin_routes WHERE kind = 'panel'").get(); return r ? fromRow(r) : null; };
  const servicesFor = (stack) => [...new Set(routes(stack).map((r) => r.service))];

  /** Connects a running service to the shared network now (the override does it on the next start). */
  async function joinNetwork(stack, service) {
    const cfg = await stacks.config(stack).catch(() => null);
    const def = cfg?.services?.[service];
    if (!def || def.network_mode) return;
    await run(['network', 'connect', NETWORK, def.container_name || `${stack}-${service}-1`]);
  }

  /** Adds the organisation's "Member" role to a resource (the Admin role stays as it is). */
  async function addMemberRole(call, c, resourceId) {
    const data = await call('GET', `/org/${encodeURIComponent(c.orgId)}/roles`);
    const member = (data?.roles || []).find((r) => !r.isAdmin && str(r.name).toLowerCase() === 'member');
    if (!member) return;
    await call('POST', `/resource/${resourceId}/roles`, { roleIds: [member.roleId] });
  }

  /** Checks the address part of the form: subdomain and a domain from Pangolin. */
  async function cleanAddress(c, body) {
    const subdomain = str(body.subdomain).toLowerCase() || null;
    if (subdomain && !SUB_RE.test(subdomain)) throw new UserError('dns.badSubdomain', { sub: subdomain });
    const domain = (await listDomains(c)).find((d) => d.domainId === str(body.domainId));
    if (!domain) throw new UserError('pg.badDomain');
    if (domain.type === 'cname' && subdomain) throw new UserError('pg.cnameNoSub', { domain: domain.baseDomain });
    const sub = domain.type === 'cname' ? null : subdomain;
    const fullDomain = fullDomainOf(sub, domain);
    if (db.prepare('SELECT 1 FROM pangolin_routes WHERE full_domain = ?').get(fullDomain)) throw new UserError('pg.taken', { address: fullDomain });
    return { subdomain: sub, domain, fullDomain };
  }

  /**
   * Creates the resource + target in Pangolin and the row here. finish() runs after the row is
   * saved (override, Caddy); when anything fails, nothing is left behind – here or in Pangolin.
   */
  async function createRoute(c, { name, address, sso, ip, port, row, finish }) {
    const call = api(c);
    // http + protocol: understood by older Pangolin versions too (newer ones read them as mode "http").
    const res = await call('PUT', `/org/${encodeURIComponent(c.orgId)}/resource`, {
      name, subdomain: address.subdomain, domainId: address.domain.domainId, http: true, protocol: 'tcp',
    });
    const resourceId = fromPangolin('resourceId', res?.resourceId, isId);
    let rowId = null;
    try {
      // The address goes into Caddy's config: only a plain host name, else the one we asked for.
      const fullDomain = HOST_RE.test(String(res.fullDomain || '').toLowerCase()) ? String(res.fullDomain).toLowerCase() : address.fullDomain;
      // New resources have Pangolin's login on; turn it off only when asked.
      if (!sso) await call('POST', `/resource/${resourceId}`, { sso: false });
      // Pangolin gives new resources only the Admin role; add Member so other users get in too.
      await addMemberRole(call, c, resourceId).catch(() => {});
      const tg = await call('PUT', `/resource/${resourceId}/target`, { siteId: c.siteId, ip, port, method: 'http', enabled: true });
      rowId = db.prepare(`INSERT INTO pangolin_routes(kind, stack, service, port, proxy_id, domain_id, subdomain, full_domain, sso, resource_id, target_id)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(row.kind, row.stack || '', row.service || '', row.port, row.proxyId ?? null,
        address.domain.domainId, address.subdomain, fullDomain, sso ? 1 : 0, resourceId, isId(tg?.targetId) ? tg.targetId : null).lastInsertRowid;
      await finish();
      return fromRow(db.prepare('SELECT * FROM pangolin_routes WHERE id = ?').get(rowId));
    } catch (err) {
      if (rowId) db.prepare('DELETE FROM pangolin_routes WHERE id = ?').run(rowId);
      await call('DELETE', `/resource/${resourceId}`).catch(() => {});
      if (rowId && row.kind !== 'stack') await domains.reloadConfig().catch(() => {});
      throw err;
    }
  }

  const connected = () => {
    const c = config();
    if (!c?.siteId) throw new UserError('pg.notConnected');
    return c;
  };

  async function addRoute(stack, body = {}) {
    const c = connected();
    stacks.assertName(stack);
    const service = str(body.service);
    const port = Number(body.port);
    if (!/^[a-zA-Z0-9][a-zA-Z0-9._-]*$/.test(service)) throw new UserError('dns.badService', { service });
    if (!Number.isInteger(port) || port < 1 || port > 65535) throw new UserError('dns.badPort');
    const address = await cleanAddress(c, body);
    const target = await domains.upstreamFor(stack, service, port);
    const [ip, tport] = [target.slice(0, target.lastIndexOf(':')), Number(target.slice(target.lastIndexOf(':') + 1))];
    return createRoute(c, {
      name: `${stack} · ${service}`, address, sso: body.sso !== false, ip, port: tport,
      row: { kind: 'stack', stack, service, port },
      finish: async () => {
        await domains.writeOverride(stack);
        await joinNetwork(stack, service).catch(() => {});
      },
    });
  }

  // Proxies and the panel go through Caddy's tunnel port: Caddy already knows how to reach
  // them (TLS of the device, Host header, the panel's lock) – Newt only has to reach Caddy.

  /** A public address for a proxy (a server or device outside Stackmoor). */
  async function addProxyRoute(proxyId, body = {}) {
    const c = connected();
    const p = proxies?.all().find((x) => x.id === proxyId);
    if (!p) throw new UserError('proxy.notFound');
    const address = await cleanAddress(c, body);
    return createRoute(c, {
      name: `${p.name} · proxy`, address, sso: body.sso !== false, ip: TUNNEL_HOST, port: TUNNEL_PORT,
      row: { kind: 'proxy', proxyId, port: p.port },
      finish: () => domains.reloadConfig(),
    });
  }

  /** A public address for the panel. Pangolin's login always stays on in front of it. */
  async function addPanelRoute(body = {}) {
    const c = connected();
    if (panelRoute()) throw new UserError('pg.panelExists');
    // The address goes through Caddy, which runs only with a local domain.
    if (!domains.publicConfig().domain) throw new UserError('pg.needsDomain');
    const address = await cleanAddress(c, body);
    return createRoute(c, {
      name: 'Stackmoor · panel', address, sso: true, ip: TUNNEL_HOST, port: TUNNEL_PORT,
      row: { kind: 'panel', port: TUNNEL_PORT },
      finish: () => domains.reloadConfig(),
    });
  }

  async function setSso(id, sso) {
    const r = db.prepare('SELECT * FROM pangolin_routes WHERE id = ?').get(id);
    if (!r) throw new UserError('pg.routeNotFound');
    if (r.kind === 'panel' && !sso) throw new UserError('pg.panelSso');
    await api()('POST', `/resource/${r.resource_id}`, { sso: Boolean(sso) });
    db.prepare('UPDATE pangolin_routes SET sso = ? WHERE id = ?').run(sso ? 1 : 0, id);
    return fromRow({ ...r, sso: sso ? 1 : 0 });
  }

  async function removeRoute(id) {
    const r = db.prepare('SELECT * FROM pangolin_routes WHERE id = ?').get(id);
    if (!r) throw new UserError('pg.routeNotFound');
    await api()('DELETE', `/resource/${r.resource_id}`).catch((err) => {
      if (err.vars?.status !== 404) throw err; // already gone in Pangolin – fine
    });
    db.prepare('DELETE FROM pangolin_routes WHERE id = ?').run(id);
    if ((r.kind || 'stack') === 'stack') await domains.writeOverride(r.stack).catch(() => {});
    else await domains.reloadConfig().catch(() => {});
  }

  /** A proxy was deleted: its public addresses go too. */
  async function removeProxy(proxyId) {
    for (const r of proxyRoutes(proxyId)) await removeRoute(r.id).catch(() => {});
  }

  /** A stack was deleted: its public addresses go too. */
  async function removeStack(stack) {
    // When Pangolin can't be reached, the address stays listed in Network → Pangolin to remove later.
    for (const r of routes(stack)) await removeRoute(r.id).catch(() => {});
  }

  return {
    publicConfig, saveConfig, listDomains, connect, disconnect, status, startAll,
    routes, servicesFor, addRoute, setSso, removeRoute, removeStack, configured: () => Boolean(config()?.siteId),
    proxyRoutes, panelRoute, addProxyRoute, addPanelRoute, removeProxy,
  };
}
