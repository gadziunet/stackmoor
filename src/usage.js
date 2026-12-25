// What the server is doing: CPU, memory, disk space, and how much each stack uses.
// The live part (CPU, memory) is read while the page is open. Sizes take longer – folders have
// to be walked through – so they are counted in the background and kept.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { docker, parseJsonLines } from './docker.js';
import { getState, setState } from './db.js';

const LIVE_MS = 3000;
const SIZES_MS = 6 * 3600e3;
const UNITS = { b: 1, kb: 1e3, mb: 1e6, gb: 1e9, tb: 1e12, kib: 1024, mib: 1024 ** 2, gib: 1024 ** 3, tib: 1024 ** 4 };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** "21.5MiB" or "1.2GB" (as Docker prints sizes) -> bytes. */
export function parseSize(text) {
  const m = String(text || '').trim().match(/^([\d.]+)\s*([a-z]+)/i);
  const unit = m && UNITS[m[2].toLowerCase()];
  return unit ? Math.round(Number(m[1]) * unit) : 0;
}

/** First line of /proc/stat -> { idle, total } (ticks since the server started). */
export function parseCpu(text) {
  const n = String(text).split('\n')[0].trim().split(/\s+/).slice(1, 9).map(Number);
  return { idle: n[3] + (n[4] || 0), total: n.reduce((a, b) => a + b, 0) };
}

/** Percent of the whole server between two samples. */
export function cpuPercent(a, b) {
  const total = b.total - a.total;
  if (total <= 0) return 0;
  return Math.min(100, Math.max(0, (1 - (b.idle - a.idle) / total) * 100));
}

/** /proc/meminfo -> bytes. "Available" counts the disk cache as free, like `free` does. */
export function parseMem(text) {
  const kb = (key) => Number(String(text).match(new RegExp(`^${key}:\\s+(\\d+)`, 'm'))?.[1] || 0) * 1024;
  return {
    total: kb('MemTotal'), used: kb('MemTotal') - kb('MemAvailable'),
    swapTotal: kb('SwapTotal'), swapUsed: kb('SwapTotal') - kb('SwapFree'),
  };
}

/** The same disk seen under two paths is listed once. */
export function uniqueDisks(disks) {
  const out = [];
  for (const d of disks) {
    const same = out.find((x) => x.total === d.total && Math.abs(x.free - d.free) < d.total * 0.001);
    if (same) same.holds.push(...d.holds);
    else out.push({ ...d, holds: [...d.holds] });
  }
  return out;
}

/** Sums CPU and memory of containers per stack; '' = containers outside the stacks. */
export function liveByStack(stats, projectOf, names, cores) {
  const out = {};
  for (const s of stats) {
    const project = projectOf.get(s.ID);
    const key = names.includes(project) ? project : '';
    out[key] ??= { cpu: 0, mem: 0 };
    out[key].cpu += (parseFloat(s.CPUPerc) || 0) / cores;
    out[key].mem += parseSize(String(s.MemUsage).split('/')[0]);
  }
  return out;
}

/**
 * Disk space per stack; '' = containers outside the stacks.
 * data = the stack's folder, its Docker volumes and files written inside its containers.
 * @param {object} df          `docker system df -v`
 * @param {Array}  containers  [{ id, image, project, volumes: [name] }]
 * @param {object} folders     stack name -> bytes (null = could not be read)
 */
export function sizesByStack(df, containers, folders) {
  const names = Object.keys(folders);
  const key = (project) => (names.includes(project) ? project : '');
  const out = Object.fromEntries(names.map((n) => [n, { data: folders[n] || 0, image: 0 }]));
  const row = (k) => (out[k] ??= { data: 0, image: 0 });

  const layer = new Map((df.Containers || []).map((c) => [c.ID, parseSize(c.Size)]));
  const imageSize = new Map((df.Images || []).map((i) => [i.ID, parseSize(i.Size)]));
  const volumeOwner = new Map();
  const counted = new Set();
  for (const c of containers) {
    const k = key(c.project);
    row(k).data += layer.get(c.id) || 0;
    // Two containers of a stack on the same image: the image is on the disk once.
    if (!counted.has(`${k}\n${c.image}`)) row(k).image += imageSize.get(c.image) || 0;
    counted.add(`${k}\n${c.image}`);
    for (const v of c.volumes) if (!volumeOwner.has(v)) volumeOwner.set(v, k);
  }
  for (const v of df.Volumes || []) {
    const project = String(v.Labels || '').match(/(?:^|,)com\.docker\.compose\.project=([^,]*)/)?.[1];
    const k = volumeOwner.get(v.Name) ?? key(project);
    row(k).data += parseSize(v.Size);
  }
  return out;
}

/** Size of a folder in bytes; stays on its own disk and gives way to everything else. */
export function folderSize(dir) {
  return new Promise((resolve) => {
    let out = '';
    const child = spawn('nice', ['-n', '19', 'du', '-skx', dir], { stdio: ['ignore', 'pipe', 'ignore'] });
    child.stdout.on('data', (d) => { out += d; });
    child.on('error', () => resolve(null));
    child.on('close', () => {
      const kb = parseInt(out, 10);
      resolve(Number.isFinite(kb) ? kb * 1024 : null);
    });
  });
}

export function createUsage({ db, stacks, stacksDir }) {
  const cores = os.cpus().length || 1;
  const readCpu = () => ({ at: Date.now(), ...parseCpu(fs.readFileSync('/proc/stat', 'utf8')) });
  let lastCpu = null;

  async function cpu() {
    try {
      if (!lastCpu || Date.now() - lastCpu.at > 30e3) {
        lastCpu = readCpu();
        await sleep(500);
      }
      const now = readCpu();
      const percent = cpuPercent(lastCpu, now);
      lastCpu = now;
      return percent;
    } catch { return null; } // no /proc (the panel started on a Mac)
  }

  function memory() {
    try { return parseMem(fs.readFileSync('/proc/meminfo', 'utf8')); } catch {
      return { total: os.totalmem(), used: os.totalmem() - os.freemem(), swapTotal: 0, swapUsed: 0 };
    }
  }

  function disks() {
    // The container's own "/" lies on the disk where Docker keeps images and volumes.
    return uniqueDisks([['stacks', stacksDir], ['docker', '/']].flatMap(([holds, dir]) => {
      try {
        const s = fs.statfsSync(dir);
        // "bavail" is what is really left for files (some space is reserved for root).
        return [{ holds: [holds], total: s.blocks * s.bsize, used: (s.blocks - s.bfree) * s.bsize, free: s.bavail * s.bsize }];
      } catch { return []; }
    }));
  }

  async function containers() {
    const ids = (await docker(['ps', '-aq', '--no-trunc'])).stdout.split('\n').filter(Boolean);
    if (!ids.length) return [];
    // A container removed in the meantime only gives an error line; the others are still printed.
    const r = await docker(['inspect', '--format', '{"id":{{json .Id}},"image":{{json .Image}},"labels":{{json .Config.Labels}},"mounts":{{json .Mounts}}}', ...ids]);
    return parseJsonLines(r.stdout).map((c) => ({
      id: c.id,
      image: c.image,
      project: c.labels?.['com.docker.compose.project'] || '',
      volumes: (c.mounts || []).filter((m) => m.Type === 'volume').map((m) => m.Name),
    }));
  }

  let live = null; // shared by all open pages: { at, promise }
  function readLive() {
    if (live && Date.now() - live.at < LIVE_MS) return live.promise;
    const promise = (async () => {
      const [percent, stats, list, all] = await Promise.all([
        cpu(), docker(['stats', '--no-stream', '--no-trunc', '--format', '{{json .}}']), stacks.list(), containers(),
      ]);
      const names = list.map((s) => s.name);
      return {
        cpu: percent, cores, load: os.loadavg(), memory: memory(), disks: disks(),
        stacks: list.map((s) => ({ name: s.name, state: s.state })),
        live: liveByStack(parseJsonLines(stats.stdout), new Map(all.map((c) => [c.id, c.project])), names, cores),
      };
    })();
    live = { at: Date.now(), promise };
    promise.then(() => { if (live?.promise === promise) live.at = Date.now(); }, () => { live = null; });
    return promise;
  }

  let counting = null;
  function countSizes() {
    counting ??= (async () => {
      const [r, all, list] = await Promise.all([
        docker(['system', 'df', '-v', '--format', '{{json .}}']), containers(), stacks.list(),
      ]);
      if (r.code !== 0) throw new Error(r.output.trim().slice(0, 300));
      const folders = {};
      for (const s of list) folders[s.name] = await folderSize(path.join(stacksDir, s.name));
      setState(db, 'usage.sizes', { at: new Date().toISOString(), stacks: sizesByStack(parseJsonLines(r.stdout)[0] || {}, all, folders) });
    })().catch((err) => {
      console.error('Counting sizes failed:', err.message);
      failedAt = Date.now();
    }).finally(() => { counting = null; });
    return counting;
  }
  let failedAt = 0;

  /** Everything for the page. Old or missing sizes start a new count in the background. */
  async function read() {
    const now = await readLive();
    const saved = getState(db, 'usage.sizes');
    const old = !saved || Date.now() - Date.parse(saved.at) > SIZES_MS || now.stacks.some((s) => !saved.stacks[s.name]);
    if (old && Date.now() - failedAt > 5 * 60e3) countSizes();
    return { ...now, sizes: saved || null, counting: Boolean(counting) };
  }

  return { read, countSizes };
}
