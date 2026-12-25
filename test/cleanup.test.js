import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { dockerLeftovers, trashedAt, tempScript, sumListing, parseMounts, createCleanup } from '../src/cleanup.js';

test('only images without a name that no container uses count as old', () => {
  const img = (Repository, Tag, Containers) => ({ Repository, Tag, Containers, UniqueSize: '10MB' });
  const r = dockerLeftovers({
    Images: [img('<none>', '<none>', '0'), img('<none>', '<none>', '1'), img('app', '1.0', '0')],
    BuildCache: [{ Size: '5MB', InUse: 'false' }, { Size: '7MB', InUse: 'true' }],
  });
  assert.deepEqual(r, { images: { count: 1, size: 10e6 }, cache: { count: 1, size: 5e6 } });
});

test('date from the name of a folder in the trash', () => {
  assert.equal(trashedAt('my-app-2026-12-01T10-20-30-123Z'), '2026-12-01T10:20:30Z');
  assert.equal(trashedAt('app-before-restore-2026-12-01T10-20-30'), '2026-12-01T10:20:30Z');
  assert.equal(trashedAt('something'), null);
});

test('temp files: folders used by containers are left alone', () => {
  const s = tempScript(['/tmp/app', "/tmp/it's [x]"]);
  assert.match(s, /! -path '\/tmp\/app' ! -path '\/tmp\/app\/\*'/);
  assert.match(s, /'\/tmp\/it'\\''s \\\[x\\\]\/\*'/);
  assert.doesNotMatch(s, /-delete/);
  assert.match(tempScript([], { remove: true }), /-delete/);
  assert.doesNotMatch(tempScript(['/tmp']), /find \/tmp /);
  assert.doesNotMatch(tempScript(['/var']), /find \/var\/tmp /);
  assert.equal(tempScript(['/']), 'true');
  execFileSync('sh', ['-n', '-c', s]);
});

test('sums a file listing', () => {
  assert.deepEqual(sumListing('-rw-r--r-- 1 0 0 100 Jan  1  2026 /tmp/a b\n-rw------- 1 1000 1000 50 Jan  1  2026 /tmp/c\n'), { count: 2, size: 150 });
  assert.deepEqual(sumListing(''), { count: 0, size: 0 });
});

test('bind mounts of containers', () => {
  assert.deepEqual(parseMounts('[{"Type":"bind","Source":"/tmp/a"},{"Type":"volume","Source":"/x"}]\n[]\nnull\n'), ['/tmp/a']);
});

test('from the trash goes only what was chosen, and nothing outside it', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sm-clean-'));
  for (const d of ['.trash/a', '.trash/b', 'live']) fs.mkdirSync(path.join(dir, d), { recursive: true });
  let busy = true;
  const c = createCleanup({ stacks: { list: async () => [] }, stacksDir: dir, system: {}, isBusy: () => busy });
  const t = (k) => k;
  await assert.rejects(c.run({ trash: ['a'] }, () => {}, t), { key: 'cleanup.busy' });
  busy = false;
  await c.run({ trash: ['a', '../live', '..', '.', ''] }, () => {}, t);
  assert.deepEqual(fs.readdirSync(path.join(dir, '.trash')), ['b']);
  assert.ok(fs.existsSync(path.join(dir, 'live')));
  fs.rmSync(dir, { recursive: true });
});
