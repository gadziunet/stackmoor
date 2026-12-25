// Freeing disk space: old image versions, Docker's build cache, folders in the trash and
// forgotten temporary files. scan() only looks; run() removes only what it was asked for.
// Docker volumes and the stacks' own folders are never touched.
import fs from 'node:fs';
import path from 'node:path';
import { docker, parseJsonLines } from './docker.js';
import { UserError } from './errors.js';
import { parseSize, folderSize } from './usage.js';

const SCAN_MS = 30e3; // folders that take longer to count are shown without a size
// The same ages systemd uses for these folders.
const TEMP = [['/tmp', 10], ['/var/tmp', 30]];

/** Old image versions (without a name, used by no container) and build cache, from `docker system df -v`. */
export function dockerLeftovers(df) {
  const images = (df.Images || []).filter((i) => i.Repository === '<none>' && i.Tag === '<none>' && String(i.Containers) === '0');
  const cache = (df.BuildCache || []).filter((c) => String(c.InUse) !== 'true');
  const sum = (list, key) => list.reduce((n, x) => n + parseSize(x[key]), 0);
  return {
    images: { count: images.length, size: sum(images, 'UniqueSize') },
    cache: { count: cache.length, size: sum(cache, 'Size') },
  };
}

/** "app-2026-12-01T10-20-30-000Z" -> when it was put in the trash, or null. */
export function trashedAt(name) {
  const m = String(name).match(/-(\d{4}-\d{2}-\d{2})T(\d{2})-(\d{2})-(\d{2})(?:-\d+)?Z?$/);
  return m ? `${m[1]}T${m[2]}:${m[3]}:${m[4]}Z` : null;
}

const quote = (s) => `'${String(s).replace(/'/g, `'\\''`)}'`;
const literal = (s) => String(s).replace(/[\\*?[\]]/g, '\\$&'); // no wildcards in -path

/**
 * Script for the server: counts (or deletes) regular files that nobody read or changed for days.
 * @param {string[]} keep  folders used by containers or the panel – skipped with everything inside
 */
export function tempScript(keep, { remove = false } = {}) {
  return TEMP.map(([dir, days]) => {
    // A container that uses the whole folder: leave all of it.
    if (keep.some((k) => dir === k || dir.startsWith(`${k.replace(/\/$/, '')}/`))) return '';
    const skip = [`${dir}/systemd-private-*`, `${dir}/snap*`,
      ...keep.filter((k) => k.startsWith(`${dir}/`)).flatMap((k) => [literal(k), `${literal(k)}/*`])]
      .map((p) => `! -path ${quote(p)}`).join(' ');
    // Not through links and not onto other disks (-xdev).
    const find = `find ${dir} -xdev -type f -mtime +${days} -atime +${days} -ctime +${days} ${skip}`;
    return `[ -d ${dir} ] && [ ! -L ${dir} ] && ${find} ${remove ? '-delete' : '-exec ls -ln {} +'} 2>/dev/null`;
  }).filter(Boolean).concat('true').join('\n');
}

/** `ls -ln` lines -> { count, size } */
export function sumListing(text) {
  const sizes = String(text).split('\n').map((l) => l.match(/^-\S*\s+\d+\s+\d+\s+\d+\s+(\d+)\s/)).filter(Boolean);
  return { count: sizes.length, size: sizes.reduce((n, m) => n + Number(m[1]), 0) };
}

export function createCleanup({ stacks, stacksDir, system, isBusy, onDone = () => {} }) {
  const trashDir = path.join(stacksDir, '.trash');
  const sizes = new Map(); // folders in the trash don't change: counted once

  const trashNames = async () => (await fs.promises.readdir(trashDir).catch(() => [])).sort();

  async function trash() {
    const names = await trashNames();
    for (const n of sizes.keys()) if (!names.includes(n)) sizes.delete(n);
    let timer;
    const limit = new Promise((r) => { timer = setTimeout(r, SCAN_MS, null); });
    const list = await Promise.all(names.map(async (name) => {
      if (!sizes.has(name)) sizes.set(name, folderSize(path.join(trashDir, name)));
      return { name, at: trashedAt(name), size: await Promise.race([sizes.get(name), limit]) };
    }));
    clearTimeout(timer);
    return list.sort((a, b) => String(b.at).localeCompare(String(a.at)));
  }

  /** Folders under /tmp that containers have mounted, and the stacks folder itself. */
  async function usedFolders() {
    const ids = (await docker(['ps', '-aq'])).stdout.split('\n').filter(Boolean);
    if (!ids.length) return [stacksDir];
    const r = await docker(['inspect', '--format', '{{json .Mounts}}', ...ids]);
    if (r.code !== 0) throw new UserError('cleanup.tempFailed');
    return [stacksDir, ...parseMounts(r.stdout)];
  }

  async function temp({ remove = false } = {}) {
    const { host } = await system.info();
    // Unraid runs from memory and keeps files it needs in /tmp.
    if (host?.unraid) throw new UserError('cleanup.unraid');
    const r = await system.hostRun(tempScript(await usedFolders(), { remove }));
    if (r.code !== 0) throw new UserError('cleanup.tempFailed');
    return sumListing(r.stdout);
  }

  async function dockerPart() {
    const r = await docker(['system', 'df', '-v', '--format', '{{json .}}']);
    if (r.code !== 0) throw new UserError('step.exitCode', { code: r.code });
    return dockerLeftovers(parseJsonLines(r.stdout)[0] || {});
  }

  async function scan(t) {
    const [d, trashList, tmp] = await Promise.all([
      dockerPart(), trash(),
      temp().catch((err) => ({ count: 0, size: 0, error: err instanceof UserError ? t(err.key, err.vars) : err.message })),
    ]);
    return { ...d, trash: trashList, temp: tmp };
  }

  let running = false;
  /** @param {object} what { images, cache, temp: boolean, trash: [names] } */
  async function run(what, write, t) {
    if (running || isBusy()) throw new UserError('cleanup.busy', {}, 409);
    running = true;
    let failed = false;
    const step = async (fn) => {
      try { await fn(); } catch (err) {
        failed = true;
        write(`✕ ${err instanceof UserError ? t(err.key, err.vars) : err.message}\n`);
      }
    };
    const prune = (args) => step(async () => {
      write(`$ docker ${args.join(' ')}\n`);
      const r = await docker(args, { onData: write });
      if (r.code !== 0) throw new UserError('step.exitCode', { code: r.code });
    });
    try {
      if ((await stacks.list()).some((s) => s.busy)) throw new UserError('cleanup.busy', {}, 409);
      // Only images without a name; never "-a", which would also take images of stopped stacks.
      if (what.images === true) await prune(['image', 'prune', '-f']);
      if (what.cache === true) await prune(['builder', 'prune', '-af']);
      const names = await trashNames();
      for (const name of Array.isArray(what.trash) ? what.trash : []) {
        if (!names.includes(name)) continue; // only what really lies in the trash
        await step(async () => {
          await fs.promises.rm(path.join(trashDir, name), { recursive: true, force: true });
          write(`✓ ${t('cleanup.log.trash', { name })}\n`);
        });
      }
      if (what.temp === true) {
        await step(async () => {
          const before = await temp();
          await temp({ remove: true });
          const after = await temp();
          write(`✓ ${t('cleanup.log.temp', { n: Math.max(0, before.count - after.count) })}\n`);
        });
      }
    } finally {
      running = false;
      onDone();
    }
    if (failed) throw new UserError('cleanup.partly');
  }

  return { scan, run };
}

/** `docker inspect` mounts (one JSON array per line) -> bind-mounted folders of the server. */
export function parseMounts(text) {
  return String(text).split('\n').filter(Boolean)
    .flatMap((line) => JSON.parse(line) || [])
    .filter((m) => m.Type === 'bind').map((m) => m.Source);
}
