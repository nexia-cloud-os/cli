import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { checkFrontendBuild, startFrontendBuild } from '../src/frontend-build.js';

test('generated App build starts, rebuilds and stops with one dev watcher', async t => {
  const root = await mkdtemp(path.join(tmpdir(), 'nexia-frontend-build-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const viteDir = path.join(root, 'node_modules', 'vite', 'dist', 'node');
  await mkdir(viteDir, { recursive: true });
  await mkdir(path.join(root, 'resources'), { recursive: true });
  await writeFile(path.join(root, 'vite.config.mjs'), 'export default {}');
  const saveSource = async content => {
    await writeFile(path.join(root, 'source.tmp'), content);
    await rename(path.join(root, 'source.tmp'), path.join(root, 'source.txt'));
  };
  await saveSource('broken');
  await writeFile(path.join(viteDir, 'index.js'), `
    const fs = require('node:fs');
    const path = require('node:path');
    exports.build = async options => {
    if (options.build.emptyOutDir !== false) throw new Error('Existing lazy chunks must be retained');
    // A build captures glob matches once; its incremental watcher only notices
    // edits to the already imported source. New files require a new graph.
    const matches = fs.readdirSync('resources').sort();
    const watcher = new (require('node:events').EventEmitter)();
    const output = path.join(process.cwd(), 'dist/frontend/.vite/manifest.json');
    fs.mkdirSync(path.dirname(output), { recursive: true });
    let previous;
    const timer = setInterval(() => {
      const current = fs.readFileSync('source.txt', 'utf8');
      if (current !== previous) {
        previous = current;
        watcher.emit('event', { code: 'START' });
        if (current === 'broken') { watcher.emit('event', { code: 'ERROR' }); watcher.emit('event', { code: 'END' }); return; }
        fs.writeFileSync(output, current);
        fs.writeFileSync(path.join(process.cwd(), 'dist/frontend/matches.json'), JSON.stringify(matches));
        setTimeout(() => { fs.writeFileSync(path.join(process.cwd(), 'dist/frontend/index.js'), current); watcher.emit('event', { code: 'END' }); }, 60);
      }
    }, 20);
    watcher.close = async () => clearInterval(timer);
    return watcher;
    };
  `);
  const build = await startFrontendBuild(root);
  const manifest = path.join(root, 'dist/frontend/.vite/manifest.json');
  try {
    for (let i = 0; i < 100 && !build.failed(); i++) await new Promise(resolve => setTimeout(resolve, 20));
    assert.equal(build.failed(), true, 'initial compilation failure leaves the watcher available');
    build.check();
    await saveSource('first');
    for (let i = 0; i < 100 && !build.ready(); i++) await new Promise(resolve => setTimeout(resolve, 20));
    assert.equal(build.ready(), true);
    assert.equal(await readFile(manifest, 'utf8'), 'first');
    assert.equal(await readFile(path.join(root, 'dist/frontend/index.js'), 'utf8'), 'first');
    const firstSnapshot = build.snapshot();
    assert.equal(await readFile(path.join(root, 'dist/frontend-generations', firstSnapshot, 'index.js'), 'utf8'), 'first');
    await saveSource('second');
    for (let i = 0; i < 50 && (await readFile(manifest, 'utf8')) !== 'second'; i++) await new Promise(resolve => setTimeout(resolve, 20));
    assert.equal(await readFile(manifest, 'utf8'), 'second');
    for (let i = 0; i < 50 && !build.ready(); i++) await new Promise(resolve => setTimeout(resolve, 20));
    assert.equal(build.ready(), true);
    assert.notEqual(build.snapshot(), firstSnapshot);
    assert.equal(await readFile(path.join(root, 'dist/frontend-generations', firstSnapshot, 'index.js'), 'utf8'), 'first');
    await saveSource('broken');
    for (let i = 0; i < 50 && !build.failed(); i++) await new Promise(resolve => setTimeout(resolve, 20));
    assert.equal(build.ready(), false, 'a failed compile cannot expose the previous frontend as ready');
    assert.equal(build.failed(), true);
    await saveSource('fixed');
    for (let i = 0; i < 50 && !build.ready(); i++) await new Promise(resolve => setTimeout(resolve, 20));
    assert.equal(build.ready(), true);
    assert.equal(build.failed(), false);
    assert.equal(await readFile(path.join(root, 'dist/frontend/index.js'), 'utf8'), 'fixed');
    const matches = path.join(root, 'dist/frontend/matches.json');
    const waitForMatches = async expected => {
      for (let i = 0; i < 100; i++) {
        if (build.ready() && await readFile(matches, 'utf8') === JSON.stringify(expected)) return;
        await new Promise(resolve => setTimeout(resolve, 20));
      }
      assert.equal(await readFile(matches, 'utf8'), JSON.stringify(expected));
      assert.equal(build.ready(), true);
    };
    await writeFile(path.join(root, 'resources', 'TaskSurface.tsx'), 'new surface');
    await waitForMatches(['TaskSurface.tsx']);
    await rename(path.join(root, 'resources', 'TaskSurface.tsx'), path.join(root, 'resources', 'RenamedSurface.tsx'));
    await waitForMatches(['RenamedSurface.tsx']);
    await rm(path.join(root, 'resources', 'RenamedSurface.tsx'));
    await waitForMatches([]);
    build.check();
  } finally { await build.close(); }
});

test('only a matching SDK build and complete generation can become ready', async t => {
  const root = await mkdtemp(path.join(tmpdir(), 'nexia-frontend-contract-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const folder = path.join(root, 'dist/frontend-generations/current');
  await mkdir(folder, { recursive: true });
  const file = (path, data) => ({ path, content: Buffer.from(JSON.stringify(data)).toString('base64') });
  const snapshot = { files: [file('package.json', { peerDependencies: { '@nexia/sdk': '^2' } }),
    file('package-lock.json', { packages: { 'node_modules/@nexia/sdk': { version: '2.1.0' } } })] };
  const check = () => checkFrontendBuild(root, 'current', snapshot, 'trial');
  const save = (built_with, imports = {}) => writeFile(path.join(folder, 'nexia-host.json'), JSON.stringify({
    version: 1, app_key: 'trial', styles: ['app.css'], compatibility: { schema_version: 1, host_contract: 1, imports,
      sdk: { package: '@nexia/sdk', required: '^2', built_with } },
  }));
  await writeFile(path.join(folder, 'index.js'), 'export {}');
  await save('2.0.0');
  await assert.rejects(check, /FRONTEND_MANIFEST_INVALID/);
  await writeFile(path.join(folder, 'app.css'), '');
  await assert.rejects(check, /SDK_VERSION_MISMATCH/);
  await save('2.1.0', { react: ['*'] });
  await assert.rejects(check, /FRONTEND_MANIFEST_INVALID/);
  await save('2.1.0');
  await check();
  const onHost = host => checkFrontendBuild(root, 'current', snapshot, 'trial', host);
  await onHost({ sdk_version: '2.3.0', sdk_compatible_versions: ['2.1.0'] });
  await assert.rejects(onHost({ sdk_version: '2.3.0', sdk_compatible_versions: [] }), /2.1.0.*2.3.0/);
  await assert.rejects(onHost(null), /SDK_HOST_UNAVAILABLE/);
  const next = { sdk_version: '3.1.0', sdk_ranges: [['3.0.0', '3.1.0']] };
  await assert.rejects(onHost(next), /SDK_VERSION_MISMATCH/);
  await onHost({ ...next, sdk_ranges: [['2.0.0', '2.3.0'], ...next.sdk_ranges] });
  await assert.rejects(onHost({ ...next, sdk_ranges: [['2.0.0', '3.1.0']] }), /SDK_HOST_UNAVAILABLE/);
  const current = { sdk_version: '2.3.0', sdk_ranges: [['2.0.0', '2.3.0']], exports: { '@nexia/sdk': ['NxTable'] } };
  await save('2.1.0', { '@nexia/sdk': ['NxTable'] });
  await onHost(current);
  await save('2.1.0', { '@nexia/sdk': ['Missing'] });
  await assert.rejects(onHost(current), /SDK_BINDING_MISSING.*2.3.0.*@nexia\/sdk.*Missing/);
  await save('2.1.0', { 'react-dom': ['render'] });
  await assert.rejects(onHost(current), /SDK_BINDING_MISSING.*module react-dom/);
  await assert.rejects(onHost({ ...current, exports: {} }), /SDK_HOST_UNAVAILABLE/);
  await save('2.1.0');
  const original = snapshot.files[0];
  snapshot.files[0] = file('package.json', { peerDependencies: { '@nexia/sdk': '^2' }, devDependencies: { '@nexia/sdk': '2.3.0' } });
  await assert.rejects(check, /SDK_VERSION_MISMATCH/);
  snapshot.files[0] = original;
  for (const version of ['1.0.0', '2.1.0-beta.1', '2.1.0+local', '3.0.0']) {
    snapshot.files[1] = file('package-lock.json', { packages: { 'node_modules/@nexia/sdk': { version } } });
    await save(version);
    await assert.rejects(check, /SDK_VERSION_MISMATCH/);
  }
});

test('missing SDK metadata cannot skip the development build check', async () => {
  for (const files of [[], [{ path: 'package.json', content: 'e30=' }]]) {
    await assert.rejects(checkFrontendBuild('.', null, { files }, 'trial'), /SDK_VERSION_MISMATCH/);
  }
});
