import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parseSize, parseCpu, cpuPercent, parseMem, uniqueDisks, liveByStack, sizesByStack } from '../src/usage.js';

test('sizes as Docker prints them', () => {
  assert.equal(parseSize('21.5MiB'), 22544384);
  assert.equal(parseSize('4.1kB'), 4100);
  assert.equal(parseSize('1.2GB (virtual 3GB)'), 1.2e9);
  assert.equal(parseSize('0B'), 0);
  assert.equal(parseSize('N/A'), 0);
});

test('CPU load between two samples', () => {
  const a = parseCpu('cpu  100 0 100 700 100 0 0 0 0 0\ncpu0 1 2 3');
  const b = parseCpu('cpu  150 0 150 750 150 0 0 0 0 0\n');
  assert.deepEqual(a, { idle: 800, total: 1000 });
  assert.equal(cpuPercent(a, b), 50);
  assert.equal(cpuPercent(a, a), 0);
});

test('memory: the disk cache counts as free', () => {
  const m = parseMem('MemTotal: 1000 kB\nMemFree: 100 kB\nMemAvailable: 600 kB\nSwapTotal: 50 kB\nSwapFree: 40 kB\n');
  assert.deepEqual(m, { total: 1024000, used: 409600, swapTotal: 51200, swapUsed: 10240 });
});

test('one disk under two paths is listed once', () => {
  const d = (holds, total, free) => ({ holds: [holds], total, used: total - free, free });
  assert.deepEqual(uniqueDisks([d('stacks', 1e6, 5e5), d('docker', 1e6, 500100)]).map((x) => x.holds), [['stacks', 'docker']]);
  assert.equal(uniqueDisks([d('stacks', 1e6, 5e5), d('docker', 2e6, 5e5)]).length, 2);
});

test('CPU and memory per stack, as a share of the whole server', () => {
  const stats = [
    { ID: 'a1', CPUPerc: '100.00%', MemUsage: '10MiB / 8GiB' },
    { ID: 'a2', CPUPerc: '20.00%', MemUsage: '5MiB / 8GiB' },
    { ID: 'x', CPUPerc: '4.00%', MemUsage: '1MiB / 8GiB' },
  ];
  const r = liveByStack(stats, new Map([['a1', 'app'], ['a2', 'app'], ['x', 'other']]), ['app'], 4);
  assert.deepEqual(r, { app: { cpu: 30, mem: 15 * 1024 ** 2 }, '': { cpu: 1, mem: 1024 ** 2 } });
});

test('disk space per stack: folder, volumes, container files and each image once', () => {
  const df = {
    Images: [{ ID: 'i1', Size: '100MB' }, { ID: 'i2', Size: '1GB' }],
    Containers: [{ ID: 'a1', Size: '1MB' }, { ID: 'a2', Size: '2MB' }, { ID: 'x', Size: '0B' }],
    Volumes: [
      { Name: 'app_db', Size: '30MB', Labels: 'com.docker.compose.project=app,com.docker.compose.volume=db' },
      { Name: 'anon', Size: '5MB', Labels: '' },
      { Name: 'left', Size: '7MB', Labels: '' },
    ],
  };
  const c = (id, image, project, volumes = []) => ({ id, image, project, volumes });
  const r = sizesByStack(df, [c('a1', 'i1', 'app', ['anon']), c('a2', 'i1', 'app'), c('x', 'i2', '')], { app: 1000, idle: null });
  assert.deepEqual(r, {
    app: { data: 1000 + 38e6, image: 100e6 },
    idle: { data: 0, image: 0 },
    '': { data: 7e6, image: 1e9 },
  });
});
