import test from 'node:test';
import { initLaravelApp } from '../src/devtools.js';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtemp, mkdir, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const cli = fileURLToPath(new URL('../src/cli.js', import.meta.url));
test('CLI owns prompts and delegates existing generator flags without reading login', { skip: process.platform === 'win32' }, async t => {
  const root = await mkdtemp(path.join(tmpdir(), 'nexia-generator-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const bin = path.join(root, 'bin'), app = path.join(root, 'app with spaces');
  await mkdir(bin); await mkdir(app);
  const log = path.join(root, 'arguments.json');
  await writeFile(path.join(bin, 'php'), `#!${process.execPath}\nimport('node:fs').then(fs => fs.appendFileSync(process.env.GENERATOR_LOG, JSON.stringify(process.argv.slice(2)) + '\\n'));\n`, { mode: 0o755 });
  await writeFile(path.join(bin, 'nexia-app'), '<?php // independent fixture', { mode: 0o755 });
  await writeFile(path.join(app, 'nexia.json'), JSON.stringify({ schema_version: '2', runtime: 'laravel', app: { app_key: 'sample' } }));
  const invoke = (args, toolPath = bin, cwd = app) => new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [cli, ...args], { cwd, env: { ...process.env, PATH: `${toolPath}${path.delimiter}${bin}`, GENERATOR_LOG: log, NEXIA_CONFIG_HOME: path.join(root, 'config') }, stdio: ['ignore', 'pipe', 'pipe'] });
    let output = '';
    child.stdout.on('data', chunk => { output += chunk; });
    child.stderr.on('data', chunk => { output += chunk; });
    child.once('error', reject); child.once('close', code => resolve({ code, output }));
  });
  await mkdir(path.join(root, 'config'));
  const expired = JSON.stringify({ endpoint: 'http://localhost:1', token: 'expired-fixture-token' });
  await writeFile(path.join(root, 'config/connection.json'), expired);
  let result = await invoke(['make', 'page', 'Summary', '--label-ko', '요약', '--no-record', '--no-navigation', '--yes']);
  assert.equal(result.code, 0, result.output);
  const calls = (await readFile(log, 'utf8')).trim().split('\n').map(JSON.parse);
  assert.equal(calls.length, 2, 'preflight must precede writes');
  assert.deepEqual(calls[0].slice(1), ['make:page', await realpath(app), 'Summary', '--label-ko', '요약', '--without-record', '--without-navigation', '--dry-run', '--no-interaction']);
  assert.deepEqual(calls[1].slice(1), ['make:page', await realpath(app), 'Summary', '--label-ko', '요약', '--without-record', '--without-navigation', '--no-interaction']);
  assert.equal(await readFile(path.join(root, 'config/connection.json'), 'utf8'), expired);
  result = await invoke(['make', 'resource', 'Request', '--label-ko', '신청', '--record-owner', 'tenant', '--no-navigation', '--yes']);
  assert.equal(result.code, 0, result.output);
  const resourceCalls = (await readFile(log, 'utf8')).trim().split('\n').map(JSON.parse).slice(-2);
  assert.deepEqual(resourceCalls[0].slice(1), ['make:resource', await realpath(app), 'Request', '--label-ko', '신청', '--label-ko-plural', '신청', '--record-owner', 'tenant', '--without-navigation', '--dry-run', '--no-interaction']);
  assert.deepEqual(resourceCalls[1].slice(1), resourceCalls[0].slice(1).filter(value => value !== '--dry-run'));
  result = await invoke(['create', 'app', 'sample', '--vendor', 'example', '--family', 'work', '--dry-run', '--yes'], bin, root);
  assert.equal(result.code, 0, result.output);
  const appCall = JSON.parse((await readFile(log, 'utf8')).trim().split('\n').at(-1));
  assert.deepEqual(appCall.slice(1), ['make:app', 'Sample', '--directory', path.join(await realpath(root), 'sample'), '--vendor', 'example', '--family', 'work', '--key', 'sample', '--table-prefix', 'sample', '--display-name', 'Sample', '--sdk', '2', '--dry-run', '--no-interaction']);
  assert.doesNotMatch(result.output, /install App dependencies/);
  result = await invoke(['create', 'app', 'candidate', '--vendor', 'example', '--family', 'work', '--sdk', '3', '--dry-run', '--yes'], bin, root);
  assert.equal(result.code, 0, result.output);
  assert.deepEqual(JSON.parse((await readFile(log, 'utf8')).trim().split('\n').at(-1)).slice(-4), ['--sdk', '3', '--dry-run', '--no-interaction']);
  result = await invoke(['create', 'app', 'candidate', '--vendor', 'example', '--family', 'work', '--sdk', '1', '--dry-run', '--yes'], bin, root);
  assert.equal(result.code, 2);
  assert.match(result.output, /--sdk 2 .* or --sdk 3/);
  result = await invoke(['create', 'app', 'candidate', '--sdk', '1 || 2'], bin, root);
  assert.equal(result.code, 2);
  assert.match(result.output, /--sdk 2 .* or --sdk 3/);

  await writeFile(path.join(app, 'nexia-app'), '<?php // must not run', { mode: 0o755 });
  result = await invoke(['make', 'resource', 'Request', '--label-ko', '신청', '--yes'], app);
  assert.equal(result.code, 1); assert.match(result.output, /independently installed/);
  result = await invoke(['make', 'resource', 'Request', '--yes']);
  assert.equal(result.code, 2); assert.match(result.output, /label-ko/);
  await writeFile(path.join(app, 'composer.json'), '{}');
  result = await invoke(['check']);
  assert.match(result.output, /Source: .*2\/2000 files/);
  assert.equal(result.code, 0, result.output);
});

test('managed generators install through nexia without global Composer or App scripts', { skip: process.platform === 'win32' }, async t => {
  const root = await mkdtemp(path.join(tmpdir(), 'nexia-managed-generator-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const bin = path.join(root, 'bin');
  const config = path.join(root, 'config');
  const log = path.join(root, 'install.json');
  await mkdir(bin);
  await writeFile(path.join(bin, 'php'), `#!${process.execPath}\nprocess.exit(0);\n`, { mode: 0o755 });
  await writeFile(path.join(bin, 'composer'), `#!${process.execPath}
const fs = require('node:fs');
const lock = process.env.COMPOSER.replace(/json$/, 'lock');
if (process.argv[2] === 'install') {
  if (fs.existsSync('fail-install')) process.exit(1);
  fs.mkdirSync('vendor/bin', { recursive: true });
  fs.mkdirSync('vendor/composer', { recursive: true });
  fs.copyFileSync(lock, 'vendor/composer/installed.json');
  fs.writeFileSync('vendor/bin/nexia-app', '<?php // installed generator');
  process.exit(0);
}
fs.writeFileSync(process.env.INSTALL_LOG, JSON.stringify({ args: process.argv.slice(2), cwd: process.cwd(), home: process.env.COMPOSER_HOME }));
const constraints = JSON.parse(fs.readFileSync(process.env.COMPOSER)).require;
fs.writeFileSync(lock, JSON.stringify({ packages: [
  { name: 'nexia-cloud-os/devtools', version: constraints['nexia-cloud-os/devtools'] === '2.0.0' ? 'v2.0.0' : 'v2.1.0' },
  { name: 'nexia-cloud-os/sdk-laravel', version: fs.existsSync('wrong-sdk') ? 'v1.0.0' : constraints['nexia-cloud-os/sdk-laravel'] === '^3.0' ? 'v3.0.0' : 'v2.3.0' },
] }));
`, { mode: 0o755 });
  const invoke = (args, cwd = root) => new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [cli, ...args], { cwd, env: { ...process.env, PATH: bin, NEXIA_CONFIG_HOME: config, INSTALL_LOG: log }, stdio: ['ignore', 'pipe', 'pipe'] });
    let output = '';
    child.stdout.on('data', chunk => { output += chunk; });
    child.stderr.on('data', chunk => { output += chunk; });
    child.once('error', reject);
    child.once('close', code => resolve({ code, output }));
  });
  let result = await invoke(['setup', '--devtools', '--dry-run']);
  assert.equal(result.code, 0, result.output);
  assert.match(result.output, /Managed generators \^2\.1/);
  result = await invoke(['setup', '--upgrade-devtools', '--yes']);
  assert.notEqual(result.code, 0);
  assert.match(result.output, /--devtools --upgrade-devtools/);
  await assert.rejects(readFile(log), { code: 'ENOENT' });
  result = await invoke(['setup', '--devtools', '--yes']);
  assert.equal(result.code, 0, result.output);
  const installed = JSON.parse(await readFile(log, 'utf8'));
  assert.deepEqual(installed.args, ['update', '--no-install', '--no-interaction', '--no-scripts', '--no-plugins', '--prefer-dist']);
  assert.equal(installed.cwd, await realpath(path.join(config, 'tools/devtools')));
  assert.equal(installed.home, path.join(config, 'tools/devtools/composer-home'));
  assert.deepEqual(JSON.parse(await readFile(path.join(installed.cwd, 'composer.json'), 'utf8')).config, { 'allow-plugins': false });
  const manifestPath = path.join(installed.cwd, 'composer.json');
  assert.equal(JSON.parse(await readFile(manifestPath, 'utf8')).require['nexia-cloud-os/devtools'], '^2.1');
  await writeFile(manifestPath, JSON.stringify({ require: { 'nexia/app-devtools': '*', 'example/keep': '^1' }, config: { 'allow-plugins': false } }));
  result = await invoke(['setup', '--devtools', '--yes']);
  assert.equal(result.code, 0, result.output);
  assert.deepEqual(JSON.parse(await readFile(manifestPath, 'utf8')).require, { 'nexia-cloud-os/devtools': '^2.1', 'nexia-cloud-os/sdk-laravel': '^2.0', 'example/keep': '^1' });
  assert.deepEqual(JSON.parse(await readFile(log, 'utf8')).args.slice(0, 5), ['update', 'nexia-cloud-os/devtools', 'nexia-cloud-os/sdk-laravel', '--with-all-dependencies', '--minimal-changes']);
  // Default and explicit SDK 2 also update the Laravel SDK behind the checker.
  for (const args of [['--sdk', '2'], ['--devtools', '--sdk', '4']]) {
    result = await invoke(['setup', ...args, '--yes']);
    assert.notEqual(result.code, 0);
  }
  result = await invoke(['setup', '--devtools', '--sdk', '3', '--yes']);
  assert.equal(result.code, 0, result.output);
  assert.deepEqual(JSON.parse(await readFile(manifestPath, 'utf8')).require,
    { 'nexia-cloud-os/devtools': '^2.1', 'nexia-cloud-os/sdk-laravel': '^3.0', 'example/keep': '^1' });
  for (const args of [[], ['--sdk', '2']]) {
    result = await invoke(['setup', '--devtools', ...args, '--yes']);
    assert.equal(result.code, 0, result.output);
    assert.deepEqual(JSON.parse(await readFile(manifestPath, 'utf8')).require,
      { 'nexia-cloud-os/devtools': '^2.1', 'nexia-cloud-os/sdk-laravel': '^2.0', 'example/keep': '^1' });
  }
  const managed = await readFile(manifestPath, 'utf8');
  const pinned = JSON.parse(managed);
  pinned.require['nexia-cloud-os/sdk-laravel'] = '2.3.0';
  await writeFile(manifestPath, JSON.stringify(pinned));
  const previousLock = await readFile(path.join(installed.cwd, 'composer.lock'), 'utf8');
  result = await invoke(['setup', '--devtools', '--upgrade-devtools', '--sdk', '3', '--yes']);
  assert.equal(result.code, 1);
  assert.match(result.output, /pinned Laravel SDK/);
  assert.deepEqual(JSON.parse(await readFile(manifestPath, 'utf8')), pinned);
  assert.equal(await readFile(path.join(installed.cwd, 'composer.lock'), 'utf8'), previousLock);
  pinned.require['nexia-cloud-os/sdk-laravel'] = '^1.0';
  await writeFile(manifestPath, JSON.stringify(pinned));
  result = await invoke(['setup', '--devtools', '--yes']);
  assert.notEqual(result.code, 0);
  assert.match(result.output, /pinned Laravel SDK/);
  assert.deepEqual(JSON.parse(await readFile(manifestPath, 'utf8')), pinned);
  await writeFile(manifestPath, managed);
  result = await invoke(['setup', '--devtools', '--sdk', '1', '--yes']);
  assert.equal(result.code, 2);
  assert.match(result.output, /--sdk 2 .* or --sdk 3/);
  assert.equal(await readFile(manifestPath, 'utf8'), managed);
  // Upgrade the CLI-managed default from the previous generator line.
  await writeFile(manifestPath, JSON.stringify({ require: { 'nexia-cloud-os/devtools': '^0.1', 'example/keep': '^1' } }));
  result = await invoke(['setup', '--devtools', '--yes']);
  assert.equal(result.code, 0, result.output);
  assert.deepEqual(JSON.parse(await readFile(manifestPath, 'utf8')).require, { 'nexia-cloud-os/devtools': '^2.1', 'nexia-cloud-os/sdk-laravel': '^2.0', 'example/keep': '^1' });
  await writeFile(manifestPath, JSON.stringify({ require: { 'nexia-cloud-os/devtools': '^0.2' } }));
  result = await invoke(['setup', '--devtools', '--yes']);
  assert.equal(result.code, 0, result.output);
  assert.equal(JSON.parse(await readFile(manifestPath, 'utf8')).require['nexia-cloud-os/devtools'], '^2.1');
  // A second setup updates the existing lock; it does not silently reinstall the old version.
  result = await invoke(['setup', '--devtools', '--yes']);
  assert.equal(result.code, 0, result.output);
  assert.equal(JSON.parse(await readFile(log, 'utf8')).args[0], 'update');
  for (const oldName of ['nexia/devtools', 'nexia/app-devtools']) {
    await writeFile(manifestPath, JSON.stringify({ require: { [oldName]: '*', 'example/keep': '^1' }, config: { 'allow-plugins': false } }));
    await writeFile(path.join(installed.cwd, 'composer.lock'), JSON.stringify({ packages: [{ name: oldName, version: '0.1.0' }] }));
    result = await invoke(['setup', '--devtools', '--yes']);
    assert.equal(result.code, 0, result.output);
    assert.deepEqual(JSON.parse(await readFile(manifestPath, 'utf8')).require, { 'nexia-cloud-os/devtools': '^2.1', 'nexia-cloud-os/sdk-laravel': '^2.0', 'example/keep': '^1' });
    assert.deepEqual(JSON.parse(await readFile(log, 'utf8')).args.slice(0, 6), ['update', 'nexia-cloud-os/devtools', 'nexia-cloud-os/sdk-laravel', oldName, '--with-all-dependencies', '--minimal-changes']);
  }
  // A previous default cannot be distinguished from an explicit constraint.
  for (const version of ['^0.2.12', '0.2.9', '1.0.0', '^1.0']) {
    await writeFile(manifestPath, JSON.stringify({ require: { 'nexia-cloud-os/devtools': version } }));
    result = await invoke(['setup', '--devtools', '--yes']);
    assert.notEqual(result.code, 0);
    assert.match(result.output, /--upgrade-devtools --sdk 2/);
    assert.equal(JSON.parse(await readFile(manifestPath, 'utf8')).require['nexia-cloud-os/devtools'], version);
  }
  await writeFile(manifestPath, JSON.stringify({ require: { 'nexia-cloud-os/devtools': '^0.2.12' } }));
  const original = await readFile(manifestPath, 'utf8');
  result = await invoke(['setup', '--devtools', '--sdk', '2', '--yes']);
  assert.notEqual(result.code, 0);
  assert.match(result.output, /--upgrade-devtools --sdk 2/);
  assert.equal(await readFile(manifestPath, 'utf8'), original);
  const lockPath = path.join(installed.cwd, 'composer.lock');
  const originalLock = JSON.stringify({ packages: [{ name: 'nexia-cloud-os/devtools', version: '0.2.12' }] });
  await writeFile(lockPath, originalLock);
  const fail = path.join(installed.cwd, 'fail-install');
  await writeFile(fail, '');
  result = await invoke(['setup', '--devtools', '--dry-run']);
  assert.equal(result.code, 1);
  assert.match(result.output, /Preserving generator constraint \^0\.2\.12/);
  result = await invoke(['setup', '--devtools', '--upgrade-devtools', '--yes']);
  assert.equal(result.code, 1);
  assert.match(result.output, /generator installation failed/);
  assert.equal(await readFile(manifestPath, 'utf8'), original);
  assert.equal(await readFile(lockPath, 'utf8'), originalLock);
  await rm(fail);
  result = await invoke(['setup', '--devtools', '--upgrade-devtools', '--yes']);
  assert.equal(result.code, 0, result.output);
  const upgraded = JSON.parse(await readFile(manifestPath, 'utf8'));
  assert.equal(upgraded.require['nexia-cloud-os/devtools'], '^2.1');
  assert.equal(upgraded.extra['nexia-managed-devtools'], '^2.1');
  assert.match(result.output, /explicit upgrade/);
  const wrongSdk = path.join(installed.cwd, 'wrong-sdk');
  const before = await readFile(lockPath, 'utf8');
  const binary = path.join(installed.cwd, 'vendor/bin/nexia-app');
  await writeFile(binary, 'previous generator');
  await writeFile(wrongSdk, '');
  result = await invoke(['setup', '--devtools', '--yes']);
  assert.equal(result.code, 1);
  assert.match(result.output, /Expected nexia-cloud-os\/sdk-laravel 2.x/);
  assert.equal(await readFile(lockPath, 'utf8'), before);
  assert.deepEqual(JSON.parse(await readFile(manifestPath, 'utf8')), upgraded);
  assert.equal(await readFile(binary, 'utf8'), 'previous generator');
  await rm(wrongSdk);
  // An explicit supported pin is preserved during name migration.
  await writeFile(manifestPath, JSON.stringify({ require: { 'nexia/devtools': '2.0.0' } }));
  result = await invoke(['setup', '--devtools', '--yes']);
  assert.equal(result.code, 0, result.output);
  assert.equal(JSON.parse(await readFile(manifestPath, 'utf8')).require['nexia-cloud-os/devtools'], '2.0.0');
  result = await invoke(['setup', '--devtools', '--sdk', '3', '--yes']);
  assert.equal(result.code, 1);
  assert.match(result.output, /requires Devtools \^2\.1/);
  assert.equal(JSON.parse(await readFile(manifestPath, 'utf8')).require['nexia-cloud-os/devtools'], '2.0.0');
  await writeFile(path.join(installed.cwd, 'composer.lock'), '{broken');
  const lastInstall = await readFile(log, 'utf8');
  result = await invoke(['setup', '--devtools', '--yes']);
  assert.equal(result.code, 1);
  assert.equal(await readFile(log, 'utf8'), lastInstall, 'Invalid locks must not be ignored');
  await writeFile(path.join(root, 'nexia.json'), JSON.stringify({ schema_version: '2', runtime: 'laravel' }));
  result = await invoke(['make', 'page', 'Summary', '--label-ko', '요약', '--yes']);
  assert.equal(result.code, 1, 'A tool located inside the App is rejected even when its path is managed');
  const app = await mkdtemp(path.join(tmpdir(), 'nexia-managed-app-'));
  t.after(() => rm(app, { recursive: true, force: true }));
  await writeFile(path.join(app, 'nexia.json'), JSON.stringify({ schema_version: '2', runtime: 'laravel' }));
  result = await invoke(['make', 'page', 'Summary', '--label-ko', '요약', '--yes'], app);
  assert.equal(result.code, 0, result.output);
  await writeFile(path.join(installed.cwd, 'vendor/composer/installed.json'), originalLock);
  result = await invoke(['make', 'page', 'Summary', '--label-ko', '요약', '--yes'], app);
  assert.equal(result.code, 1);
  assert.match(result.output, /Expected nexia-cloud-os\/devtools 2.x/);
});

test('PHP SDK 3 scaffolds require React 2 for peer and development and preserve existing Apps', async t => {
  const root = await mkdtemp(path.join(tmpdir(), 'nexia-php3-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const app = path.join(root, 'sample');
  const options = { vendor: 'example', family: 'work', sdk: '3' };
  const scaffold = (php, peer, dev) => initLaravelApp(app, options, { generate: async args => {
    const directory = args[3];
    await mkdir(path.join(directory, 'resources/js'), { recursive: true });
    await writeFile(path.join(directory, 'resources/js/index.ts'), '');
    await writeFile(path.join(directory, 'nexia.json'), '{}');
    await writeFile(path.join(directory, 'composer.json'), JSON.stringify({ require: { 'nexia-cloud-os/sdk-laravel': php } }));
    await writeFile(path.join(directory, 'package.json'), JSON.stringify({ peerDependencies: { '@nexia/sdk': peer }, devDependencies: { '@nexia/sdk': dev } }));
  } });
  for (const ranges of [['^2.0', '^2.0', '^2.0'], ['^3.0', '^3.0', '^2.0'], ['^3.0', '^2.0', '^3.0']]) {
    await assert.rejects(scaffold(...ranges), /Generated SDK requirements/);
  }
  await scaffold('^3.0', '^2.0', '^2.0');
  await writeFile(path.join(app, 'composer.lock'), 'pinned');
  await assert.rejects(scaffold('^2.0', '^2.0', '^2.0'), /Existing files/);
  assert.equal(await readFile(path.join(app, 'composer.lock'), 'utf8'), 'pinned');
});
