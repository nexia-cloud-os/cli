import test from 'node:test';
import { EventEmitter } from 'node:events';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, writeFile, rm, mkdir, symlink } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { isNewer, releaseTag, latestVersion, releaseNotes, updateCli, installCli } from '../src/update.js';
import { createInput, Cancelled } from '../src/input.js';
import { parseCommand, helpText } from '../src/commands.js';

const day = 86400000;
async function fixture(t, answer = 'skip', options = {}) {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'nexia-update-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const calls = { lookups: 0, installs: [], questions: [], logs: [] };
  const input = createInput(options, { input: { isTTY: true }, output: { isTTY: true, write() {} }, ask: async question => { calls.questions.push(question); return answer; } });
  const settings = { automatic: true, current: '1.0.0', cacheFile: path.join(directory, 'update.json'), now: day * 100, env: {}, installedGlobally: true,
    getLatest: async () => { calls.lookups++; return '1.0.1'; }, getReleaseNotes: async () => '- Improved update guidance.', installVersion: async version => { calls.installs.push(version); }, log: text => calls.logs.push(text) };
  return { input, settings, calls };
}

test('SemVer ordering handles prereleases, release versions, metadata and invalid input', () => {
  for (const [a, b] of [['0.2.0-alpha.10', '0.2.0-alpha.9'], ['0.2.0', '0.2.0-alpha.10'], ['1.0.0', '0.99.99'], ['1.0.0-beta', '1.0.0-alpha'], ['1.0.0-alpha.1', '1.0.0-alpha'], ['1.0.0-a', '1.0.0-1']]) {
    assert.equal(isNewer(a, b), true, `${a} > ${b}`);
    assert.equal(isNewer(b, a), false);
  }
  for (const version of ['0.2.0-alpha.7', '0.2.0-alpha.7+build', '0.2.0-alpha.07', 'latest', '1.0.0; touch /tmp/no', null, '01.0.0']) assert.equal(isNewer(version, '0.2.0-alpha.7'), false);
});

test('only stable and numbered alpha packages have a publishable channel', () => {
  assert.equal(releaseTag('1.0.0'), 'latest');
  assert.equal(releaseTag('0.2.0-alpha.70'), 'alpha');
  for (const version of ['1.0.0-beta.1', '1.0.0-alpha', '1.0.0-alpha.01', '1.0.0+build', 'v1.0.0', null]) {
    assert.equal(releaseTag(version), null);
  }
});

test('stable update ignores the previous alpha cache and reuses the stable result', async t => {
  const { input, settings, calls } = await fixture(t, 'skip');
  await writeFile(settings.cacheFile, JSON.stringify({ checkedAt: settings.now, latest: '3.0.0-alpha.1' }));
  for (let i = 0; i < 2; i++) assert.equal(await updateCli(input, {}, settings), false);
  assert.equal(calls.lookups, 1);
  assert.ok(calls.questions.every(question => !question.includes('alpha')));
  assert.equal(JSON.parse(await readFile(settings.cacheFile, 'utf8')).channel, 'latest');
});

test('registry request is bounded and validates the package and version', async () => {
  const urls = [];
  assert.equal(await latestVersion(async (url, options) => {
    urls.push(url);
    assert.equal(options.redirect, 'error');
    assert.ok(options.signal instanceof AbortSignal);
    return { ok: true, json: async () => ({ name: '@nexia/cli', version: '1.0.1' }) };
  }), '1.0.1');
  assert.deepEqual(urls, [
    'https://registry.npmjs.org/@nexia%2fcli/latest',
    'https://registry.npmjs.org/@nexia%2fcli/1.0.1',
  ]);
  for (const version of ['0.1.0-alpha.1', '2.0.0-alpha.1']) {
    assert.equal(await latestVersion(async () => ({ ok: true, json: async () => ({ name: '@nexia/cli', version }) })), null);
  }
  for (const data of [{ name: '@nexia/cli', version: '2.0.0-beta.1' }, { name: 'other', version: '1.0.0' }, { name: '@nexia/cli', version: '--bad' }]) await assert.rejects(latestVersion(async () => ({ ok: true, json: async () => data })), /Invalid/);
  await assert.rejects(latestVersion(async () => ({ ok: false, status: 503 })), /503/);
  await assert.rejects(latestVersion(async url => url.endsWith('/latest')
    ? { ok: true, json: async () => ({ name: '@nexia/cli', version: '1.0.1' }) }
    : { ok: false, status: 404 }), /not installable yet/);
});

test('release notes validate the target and strip terminal controls', async () => {
  const version = '0.2.0-alpha.10';
  const response = data => ({ ok: true, json: async () => data });
  assert.equal(await releaseNotes(version, async (url, options) => {
    assert.equal(url, `https://api.github.com/repos/nexia-cloud-os/cli/releases/tags/v${version}`);
    assert.equal(options.redirect, 'error');
    assert.ok(options.signal instanceof AbortSignal);
    return response({ tag_name: `v${version}`, body: '\u001b[31mFixed\u001b[0m\r\n- Safe\u0007' });
  }), 'Fixed\n- Safe');
  for (const data of [{ tag_name: 'v1.0.0', body: 'wrong' }, { tag_name: `v${version}`, body: 42 }, { tag_name: `v${version}`, body: 'draft', draft: true }]) {
    await assert.rejects(releaseNotes(version, async () => response(data)), /Invalid/);
  }
  await assert.rejects(releaseNotes('--bad', () => assert.fail('must not fetch')), /Invalid/);
  await assert.rejects(releaseNotes(version, async () => ({ ok: false, status: 404 })), /404/);
});

test('successful updates and dry runs display bounded release notes', async t => {
  for (const dryRun of [false, true]) {
    const { input, settings, calls } = await fixture(t);
    await updateCli(input, { 'dry-run': dryRun }, { ...settings, automatic: false, getReleaseNotes: async version => {
      assert.equal(version, '1.0.1');
      assert.equal(calls.installs.length, dryRun ? 0 : 1);
      return '- Fixed update guidance.\n'.repeat(20);
    } });
    assert.match(calls.logs.at(-1), /What's new in 1\.0\.1:/);
    assert.match(calls.logs.at(-1), /Fixed update guidance/);
    assert.match(calls.logs.at(-1), /\n…\nRelease notes: https:\/\/github.com\/nexia-cloud-os\/cli\/releases\/tag\/v1.0.1/);
    assert.equal(calls.logs.at(-1).split('\n').length, 15);
  }
});

test('missing or unavailable release notes never fail a successful update', async t => {
  for (const getReleaseNotes of [async () => '', async () => { throw new Error('offline'); }]) {
    const { input, settings, calls } = await fixture(t, 'update');
    assert.equal(await updateCli(input, {}, { ...settings, getReleaseNotes }), true);
    assert.match(calls.logs.at(-1), /Release notes unavailable/);
    assert.deepEqual(calls.installs, ['1.0.1']);
  }
});

test('skipped updates and failed installations never fetch release notes', async t => {
  const { input, settings } = await fixture(t);
  const getReleaseNotes = () => assert.fail('must not fetch');
  assert.equal(await updateCli(input, {}, { ...settings, getReleaseNotes }), false);
  await assert.rejects(updateCli(input, {}, { ...settings, automatic: false, getReleaseNotes,
    installVersion: async () => { throw new Error('npm failed'); } }), /npm failed/);
});

test('skip continues the command and cached version avoids another lookup', async t => {
  const { input, settings, calls } = await fixture(t);
  const statuses = [];
  assert.equal(await updateCli(input, {}, { ...settings, onChecked: status => statuses.push(status) }), false);
  assert.equal(await updateCli(input, {}, settings), false);
  assert.equal(calls.lookups, 1);
  assert.equal(calls.questions.length, 2);
  assert.deepEqual(statuses, [{ current: '1.0.0', latest: '1.0.1', updateAvailable: true, checkFailed: false }]);
  assert.deepEqual(calls.installs, []);
  await updateCli(input, {}, { ...settings, now: settings.now + day });
  assert.equal(calls.lookups, 2);
});

test('automatic check refreshes a cached current version and discovers a new release', async t => {
  const { input, settings, calls } = await fixture(t);
  await mkdir(path.dirname(settings.cacheFile), { recursive: true });
  await writeFile(settings.cacheFile, JSON.stringify({ channel: 'latest', checkedAt: settings.now - 1, latest: settings.current, failed: false }));
  const statuses = [];
  assert.equal(await updateCli(input, {}, { ...settings, fresh: true, onChecked: status => statuses.push(status) }), false);
  assert.equal(calls.lookups, 1);
  assert.equal(calls.questions.length, 1);
  assert.deepEqual(statuses, [{ current: '1.0.0', latest: '1.0.1', updateAvailable: true, checkFailed: false }]);
});

test('skip until next version suppresses that release and prompts for the next one', async t => {
  const { input, settings, calls } = await fixture(t, 'skip-version');
  await updateCli(input, {}, settings);
  assert.equal(JSON.parse(await readFile(settings.cacheFile, 'utf8')).skippedVersion, '1.0.1');
  assert.match(calls.questions[0], /1\. Update\n\s+2\. Skip\n\s+3\. Skip Until Next Version/);
  assert.equal(await updateCli(input, {}, { ...settings, fresh: true, now: settings.now + 1 }), false);
  assert.equal(calls.questions.length, 1);
  settings.getLatest = async () => { calls.lookups++; return '1.0.2'; };
  assert.equal(await updateCli(input, {}, { ...settings, fresh: true, now: settings.now + 2 }), false);
  assert.equal(calls.questions.length, 2);
  assert.equal(JSON.parse(await readFile(settings.cacheFile, 'utf8')).skippedVersion, '1.0.2');
  assert.equal(calls.lookups, 3);
});

test('explicit update installs immediately without confirmation', async t => {
  const { input, settings, calls } = await fixture(t);
  assert.equal(await updateCli(input, {}, { ...settings, automatic: false }), true);
  assert.equal(calls.questions.length, 0);
  assert.deepEqual(calls.installs, ['1.0.1']);
  assert.match(calls.logs[0], /npm install -g @nexia\/cli@1\.0\.1/);
});

test('automatic update returns a stop signal only after installing the displayed version', async t => {
  const { input, settings, calls } = await fixture(t, 'update');
  assert.equal(await updateCli(input, {}, settings), true);
  assert.deepEqual(calls.installs, ['1.0.1']);
  assert.match(calls.logs.at(-1), /1.0.1/);
});

test('automation, dry runs, explicit yes and source checkouts never auto-check', async t => {
  const { input, settings, calls } = await fixture(t, 'update');
  for (const options of [{ json: true }, { 'no-interactive': true }, { 'dry-run': true }, { yes: true }]) assert.equal(await updateCli(input, options, settings), false);
  for (const extra of [{ env: { CI: 'true' } }, { installedGlobally: false }]) assert.equal(await updateCli(input, {}, { ...settings, ...extra }), false);
  assert.equal(await updateCli({ interactive: false }, {}, settings), false);
  assert.equal(calls.lookups, 0);
  assert.equal(calls.questions.length, 0);
  assert.deepEqual(calls.installs, []);
});

test('network failures are cached and fail open only for automatic checks', async t => {
  const { input, settings, calls } = await fixture(t);
  const statuses = [];
  settings.getLatest = async () => { calls.lookups++; throw new Error('offline'); };
  assert.equal(await updateCli(input, {}, { ...settings, onChecked: status => statuses.push(status) }), false);
  assert.equal(await updateCli(input, {}, { ...settings, onChecked: status => statuses.push(status) }), false);
  assert.equal(calls.lookups, 1);
  assert.equal(statuses.length, 2);
  assert.ok(statuses.every(status => status.current === '1.0.0' && status.latest === null && status.checkFailed));
  await assert.rejects(updateCli(input, {}, { ...settings, automatic: false }), /offline/);
  assert.deepEqual(calls.installs, []);
});

test('corrupt or unwritable cache does not block the original command', async t => {
  const { input, settings } = await fixture(t);
  await writeFile(settings.cacheFile, '{broken');
  assert.equal(await updateCli(input, {}, settings), false);
  assert.equal(JSON.parse(await readFile(settings.cacheFile, 'utf8')).latest, '1.0.1');
  assert.equal(await updateCli(input, {}, { ...settings, cacheFile: path.join(settings.cacheFile, 'impossible') }), false);
});

test('explicit dry run only previews while noninteractive update installs directly', async t => {
  const { settings, calls } = await fixture(t);
  const dry = createInput({ 'dry-run': true }, { output: { write() {} } });
  await updateCli(dry, { 'dry-run': true }, { ...settings, automatic: false });
  await assert.rejects(readFile(settings.cacheFile), { code: 'ENOENT' });
  assert.deepEqual(calls.installs, []);
  assert.match(calls.logs[0], /npm install -g @nexia\/cli@1\.0\.1/);
  const unattended = createInput({ 'no-interactive': true }, { output: { write() {} } });
  assert.equal(await updateCli(unattended, {}, { ...settings, automatic: false }), true);
  assert.deepEqual(calls.installs, ['1.0.1']);
});

test('current or newer installed versions do not prompt or downgrade', async t => {
  const { input, settings, calls } = await fixture(t, 'update');
  for (const current of ['1.0.1', '1.0.2', '2.0.0']) assert.equal(await updateCli(input, {}, { ...settings, current }), false);
  assert.equal(calls.questions.length, 0);
  assert.deepEqual(calls.installs, []);
});

test('cancellation and installation failure stop the command without success output', async t => {
  const { input, settings, calls } = await fixture(t, 'update');
  await assert.rejects(updateCli(input, {}, { ...settings, installVersion: async () => { throw new Error('npm failed'); } }), /npm failed/);
  assert.equal(calls.logs.some(text => /Updated to/.test(text)), false);
  await assert.rejects(updateCli({ interactive: true, choice: async () => { throw new Cancelled(); } }, {}, settings), Cancelled);
});

test('update command keeps compatibility and preview flags without arbitrary package/channel input', () => {
  assert.equal(parseCommand(['update', '--no-interactive', '--yes']).name, 'update');
  assert.equal(parseCommand(['update', '--dry-run']).options['dry-run'], true);
  for (const args of [['update', 'other-package'], ['update', '--tag', 'latest'], ['update', '--json']]) assert.throws(() => parseCommand(args));
  assert.match(helpText('update'), /--dry-run/);
});


test('installer verifies npm ownership and passes an exact version without a shell', async t => {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'nexia-install-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const root = path.join(directory, '@nexia', 'cli');
  await mkdir(root, { recursive: true });
  const pkg = path.join(root, 'package.json');
  await writeFile(pkg, JSON.stringify({ version: '0.2.0-alpha.7' }));
  const options = { root, platform: 'darwin', findNpm: async () => '/usr/bin/npm',
    run: async (file, args, config) => {
      assert.equal(file, '/usr/bin/npm');
      assert.deepEqual(args, ['root', '--global']);
      assert.equal(config.timeout, 5000);
      return { stdout: directory + '\n' };
    },
    start: (file, args, config) => {
      assert.equal(file, '/usr/bin/npm');
      assert.deepEqual(args, ['install', '--global', '@nexia/cli@0.2.0-alpha.10', '--registry=https://registry.npmjs.org/']);
      assert.equal(config.shell, false);
      assert.equal(config.stdio, 'inherit');
      const child = new EventEmitter();
      writeFile(pkg, JSON.stringify({ version: '0.2.0-alpha.10' })).then(() => child.emit('close', 0), error => child.emit('error', error));
      return child;
    } };
  await installCli('0.2.0-alpha.10', options);
  const forbid = () => assert.fail('must not install');
  await assert.rejects(installCli('0.2.0-alpha.10', { ...options, root: directory, start: forbid }), /not the active/);
  await assert.rejects(installCli('0.2.0-alpha.10', { ...options, platform: 'win32', start: forbid }), /terminal/);
  await assert.rejects(installCli('0.2.0-alpha.10', { ...options, findNpm: async () => null, start: forbid }), /not found/);
  await assert.rejects(installCli('--bad', { ...options, start: forbid }), /Invalid/);
  for (const code of [1, 0]) {
    await writeFile(pkg, JSON.stringify({ version: '0.2.0-alpha.7' }));
    await assert.rejects(installCli('0.2.0-alpha.10', { ...options, start: () => {
      const child = new EventEmitter();
      queueMicrotask(() => child.emit('close', code));
      return child;
    } }), code ? /update failed/ : /Could not verify/);
  }
  await rm(root, { recursive: true });
  const source = path.join(directory, 'source');
  await mkdir(source);
  await symlink(source, root, 'dir');
  await assert.rejects(installCli('0.2.0-alpha.10', { ...options, root: source, start: forbid }), /npm-linked/);
});
