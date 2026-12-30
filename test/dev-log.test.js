import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, rm } from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { startNativePreview } from '../src/native-preview.js';
import { nextRuntimeLogDelay, watchRuntimeLogs } from '../src/runtime-logs.js';

test('browser diagnostics require the workspace origin, private App token and live selection', async t => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'nexia-log-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  await mkdir(path.join(root, 'dist/frontend'), { recursive: true });
  await writeFile(path.join(root, 'dist/frontend/index.js'), 'export {};');
  let state = { operation_id: 'operation' };
  const logs = [], origin = 'http://workspace.localhost:8081';
  const server = await startNativePreview(root, { port: 0, workspaceOrigin: origin, state: () => state, log: line => logs.push(line) });
  t.after(() => server.close());
  const manifest = await fetch(`${server.url}/__nexia_native`, { headers: { Origin: origin } }).then(r => r.json());
  const url = new URL('__nexia_diagnostics', manifest.entry);
  const send = (body, from = origin, target = url) => fetch(target, { method: 'POST', headers: { Origin: from, 'Content-Type': 'text/plain' }, body: JSON.stringify(body) });
  assert.equal((await send([{ level: 'error', message: 'Boom\n\x1b[2Jframe' }])).status, 204);
  assert.equal(logs.length, 2);
  assert.equal(manifest.verbose_logs, false);
  assert.equal((await send([{ level: 'info', message: 'quiet by default' }])).status, 204);
  assert.equal(logs.length, 2);
  assert.equal((await send([{ level: 'info', message: '[NEXIA_READ_BATCH_INFO] Undeclared read runs individually; deployment is not blocked.' }])).status, 204);
  assert.equal(logs.length, 3);
  assert.match(logs[2], /browser info/);
  await send([{ level: 'info', message: '[NEXIA_SDK] App build 2.1.0 · browser host 0.11.9' }]);
  assert.match(logs[3], /browser info.*App build 2.1.0 · browser host 0.11.9/);
  assert.ok(logs.every(line => !line.includes('\x1b[2J')));
  assert.equal((await send([], 'http://evil.example')).status, 403);
  assert.equal((await send([], origin, `${server.url}/${'0'.repeat(64)}/__nexia_diagnostics`)).status, 404);
  assert.equal((await send([{ level: 'error', message: 'x'.repeat(20000) }])).status, 413);
  assert.equal((await send([{ level: 'invalid', message: 'x' }])).status, 400);
  state = null;
  assert.equal((await send([])).status, 404);
});

test('runtime logs advance a cursor, never write, and stop polling on cancellation', async t => {
  const original = globalThis.fetch;
  t.after(() => { globalThis.fetch = original; });
  const urls = [], logs = [], controller = new AbortController();
  globalThis.fetch = async (url, options) => {
    urls.push(url);
    assert.equal(options.method, 'GET');
    const second = urls.length === 2;
    if (second) controller.abort();
    return new Response(JSON.stringify({ operation_id: 'operation', cursor: 2, truncated: false,
      entries: second ? [] : [{ id: 2, level: 'error', message: 'PHP failure' }],
    }), { headers: { 'Content-Type': 'application/json' } });
  };
  const watcher = watchRuntimeLogs({ endpoint: 'http://127.0.0.1:4310', token: 'test' }, 'operation', { log: line => logs.push(line), signal: controller.signal, interval: 1 });
  await new Promise(resolve => controller.signal.addEventListener('abort', resolve, { once: true }));
  await watcher.close();
  assert.match(urls[1], /after=2&verbose=0$/);
  assert.equal(logs.length, 1);
  assert.match(logs[0], /PHP failure/);
});

test('idle log checks cap at thirty seconds and new output resumes the fast interval', () => {
  let delay = 2000;
  const delays = Array.from({ length: 6 }, () => delay = nextRuntimeLogDelay(delay, false, 2000));
  assert.deepEqual(delays, [6000, 18000, 30000, 30000, 30000, 30000]);
  assert.equal(nextRuntimeLogDelay(delay, true, 2000), 2000);
});

test('a failed local log write leaves terminal output and the existing poll cursor available', async t => {
  const original = globalThis.fetch;
  const controller = new AbortController();
  const urls = [], logs = [];
  let writes = 0;
  globalThis.fetch = async url => {
    urls.push(url);
    const id = urls.length;
    return new Response(JSON.stringify({ operation_id: 'operation', cursor: id, truncated: false,
      entries: [{ id, level: 'error', message: 'runtime message ' + id }] }));
  };
  const watcher = watchRuntimeLogs({ endpoint: 'http://127.0.0.1:4310', token: 'test' }, 'operation', {
    signal: controller.signal, interval: 3,
    log(line) { logs.push(line); if (line.includes('runtime message 2')) controller.abort(); },
    async archive() { writes++; throw new Error('local disk failure'); },
  });
  t.after(async () => { await watcher.close(); globalThis.fetch = original; });
  await new Promise(resolve => controller.signal.addEventListener('abort', resolve, { once: true }));
  assert.equal(writes, 1);
  assert.match(urls[1], /after=1&verbose=0$/);
  assert.match(logs[0], /runtime message 1/);
  assert.match(logs[1], /Could not save local runtime logs/);
  assert.match(logs[2], /runtime message 2/);
});

test('a source edit wakes an idle log check without waiting for its timer', async t => {
  const original = globalThis.fetch, controller = new AbortController();
  let calls = 0, first;
  const times = [];
  const requested = new Promise(resolve => { first = resolve; });
  globalThis.fetch = async () => {
    times.push(Date.now());
    if (++calls === 1) first();
    else controller.abort();
    return new Response(JSON.stringify({ operation_id: 'operation', cursor: 0, truncated: false, entries: [] }),
      { headers: { 'Content-Type': 'application/json' } });
  };
  const watcher = watchRuntimeLogs({ endpoint: 'http://127.0.0.1:4310', token: 'test' }, 'operation', {
    log: () => {}, signal: controller.signal, interval: 80,
  });
  t.after(async () => { controller.abort(); await watcher.close(); globalThis.fetch = original; });
  await requested;
  await new Promise(resolve => setImmediate(resolve));
  for (let i = 0; i < 10; i++) watcher.wake();
  await Promise.race([
    new Promise(resolve => controller.signal.addEventListener('abort', resolve, { once: true })),
    new Promise((_, reject) => setTimeout(() => reject(new Error('source edit did not wake log polling')), 500)),
  ]);
  assert.equal(calls, 2);
  assert.ok(times[1] - times[0] >= 60, 'repeated source events do not bypass the minimum polling interval');
});

test('source edits do not bypass runtime log rate-limit backoff', async t => {
  const original = globalThis.fetch, controller = new AbortController();
  let calls = 0, first;
  const requested = new Promise(resolve => { first = resolve; });
  globalThis.fetch = async () => {
    calls++; first();
    return new Response('{}', { status: 429, headers: { 'Content-Type': 'application/json', 'Retry-After': '20' } });
  };
  const watcher = watchRuntimeLogs({ endpoint: 'http://127.0.0.1:4310', token: 'test' }, 'operation', {
    log: () => {}, signal: controller.signal, interval: 20,
  });
  t.after(async () => { controller.abort(); await watcher.close(); globalThis.fetch = original; });
  await requested;
  await new Promise(resolve => setImmediate(resolve));
  watcher.wake();
  await new Promise(resolve => setTimeout(resolve, 50));
  assert.equal(calls, 1);
});


test('build logs bound newline-free output and drop a flood after one warning', async () => {
  const { PassThrough } = await import('node:stream');
  const { pipeBuildLogs } = await import('../src/dev-log.js');
  const output = [], stream = new PassThrough();
  pipeBuildLogs(stream, line => output.push(line), 'info');
  stream.write(Buffer.alloc(1024 * 1024, 120));
  assert.equal(output.length, 1);
  assert.ok(output[0].length < 8300);
  stream.write('\nrecovered\n');
  assert.match(output[1], /recovered/);
  stream.end('line\n'.repeat(1000));
  await new Promise(resolve => stream.once('end', resolve));
  assert.equal(output.length, 121);
  assert.match(output.at(-1), /Log limit reached/);
});

test('default build output collapses verbose Vite reporter warnings', async () => {
  const { PassThrough } = await import('node:stream');
  const { pipeBuildLogs } = await import('../src/dev-log.js');
  const output = [], stream = new PassThrough();
  pipeBuildLogs(stream, line => output.push(line), 'warning');
  const warning = '[plugin:vite:reporter]\n(!) /long/path/module.ts is dynamically imported by /one.ts but also statically imported by /two.ts\n';
  stream.end(warning.repeat(20));
  await new Promise(resolve => stream.once('end', resolve));
  assert.equal(output.length, 1);
  assert.match(output[0], /mixed static\/dynamic imports/);
  assert.doesNotMatch(output[0], /long\/path/);
});


test('verbose is an explicit boolean dev option', async () => {
  const { parseCommand, validateOptions } = await import('../src/commands.js');
  const result = parseCommand(['dev', '--verbose']);
  assert.equal(result.options.verbose, true);
  validateOptions('dev', result.options);
});

test('quiet log polling backs off and new output restores the fast interval', async t => {
  const original = globalThis.fetch;
  const controller = new AbortController();
  const times = [];
  globalThis.fetch = async () => {
    times.push(performance.now());
    const calls = times.length;
    if (calls === 4) controller.abort();
    return new Response(JSON.stringify({ operation_id: 'operation', cursor: calls < 3 ? 0 : 1, truncated: false,
      entries: calls === 3 ? [{ id: 1, level: 'warning', message: 'new output' }] : [],
    }), { headers: { 'Content-Type': 'application/json' } });
  };
  const watcher = watchRuntimeLogs({ endpoint: 'http://127.0.0.1:4310', token: 'test' }, 'operation', {
    log: () => {}, signal: controller.signal, interval: 20,
  });
  t.after(async () => { controller.abort(); await watcher.close(); globalThis.fetch = original; });
  await new Promise(resolve => controller.signal.addEventListener('abort', resolve, { once: true }));
  await watcher.close();
  assert.equal(times.length, 4);
  assert.ok(times[1] - times[0] >= 30, 'first quiet response waits twice the base interval');
  assert.ok(times[2] - times[1] >= 65, 'second quiet response backs off again');
  assert.ok(times[3] - times[2] >= 15, 'new output resumes the base interval');
});

test('actual SDK deprecation warnings appear once per symbol across watcher rebuilds', async () => {
  const { PassThrough } = await import('node:stream');
  const { pipeBuildLogs } = await import('../src/dev-log.js');
  const stream = new PassThrough(), output = [];
  pipeBuildLogs(stream, line => output.push(line), 'warning');
  const warning = '[NEXIA_SDK_DEPRECATED] allowsManualAppFallback: use permitsManualFallback. Removal version is not scheduled.';
  stream.write(warning + '\n' + warning + '\n');
  stream.end('[NEXIA_SDK_DEPRECATED] isRetryableHandoffFailure: use isRetryableFailure. Removal version is not scheduled.\n');
  assert.equal(output.length, 2);
  assert.match(output[0], /Removal version is not scheduled/);
});

test('error locations wrap without losing their file and line in the default reporter', async () => {
  const { devLog } = await import('../src/dev-log.js');
  const { createDevReporter } = await import('../src/dev-output.js');
  const output = [], stream = { isTTY: false, columns: 60 };
  const reporter = createDevReporter(line => output.push(line), { stream });
  const location = '/project/' + 'long-directory/'.repeat(30) + 'Broken.tsx:123:4';
  devLog(line => reporter.message('trial', line), 'build', 'error', location);
  assert.ok(output.join('\n').split('\n').map(line => line.replace(/^✕ trial  /, '')).join('').includes(location));
  assert.doesNotMatch(output.join('\n'), /truncated/);
});

test('Vite transform errors retain the following source location as errors', async () => {
  const { PassThrough } = await import('node:stream');
  const { pipeBuildLogs } = await import('../src/dev-log.js');
  const output = [], stream = new PassThrough();
  pipeBuildLogs(stream, line => output.push(line), 'warning');
  const location = '/project/' + 'long-directory/'.repeat(30) + 'Broken.tsx:123:4: ERROR: Missing closing tag';
  stream.end('[commonjs] Transform failed with 1 error:\n' + location + '\n');
  await new Promise(resolve => stream.once('end', resolve));
  assert.ok(output.every(line => line.startsWith('[build error]')));
  assert.ok(output.join('\n').includes(location));
});
