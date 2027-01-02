import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, readdir, readFile, writeFile, symlink, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { refreshProjectInstructions } from '../src/project-instructions.js';
import { bindWorkspace, findWorkspace, discoverApps, resolveAppDirectory } from '../src/workspace.js';

test('project binding writes the original instructions and preserves existing files and symlinks', async t => {
  const root = await mkdtemp(path.join(tmpdir(), 'nexia-workspace-agents-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const binding = { endpoint: 'http://localhost:8080', project: { id: '11111111-1111-4111-8111-111111111111', name: 'Timeline $& {{ endpoint }}' } };
  const file = path.join(root, 'AGENTS.md');
  await bindWorkspace(root, binding);
  const instructions = await readFile(file, 'utf8');
  assert.ok(instructions.includes('Project name: "Timeline $& {{ endpoint }}"'));
  assert.ok(instructions.includes(`nexia connect ${binding.project.id}`));
  assert.ok(instructions.includes(`Platform: ${binding.endpoint}`));
  assert.ok(instructions.includes('## Delivery and safety'));
  assert.ok(instructions.includes('nexia docs search "topic"'));
  assert.ok(instructions.includes('nexia docs read <document-id>'));
  assert.ok(instructions.includes('building-apps-large-data-processing'));
  assert.ok(instructions.includes('Reconcile uncertain writes'));
  await writeFile(file, 'Custom project rules\n');
  await bindWorkspace(root, binding);
  assert.equal(await readFile(file, 'utf8'), 'Custom project rules\n');
  await rm(file);
  const target = path.join(root, 'custom.md');
  await writeFile(target, 'Linked rules\n');
  await symlink(target, file);
  await bindWorkspace(root, binding);
  assert.equal(await readFile(target, 'utf8'), 'Linked rules\n');
});

test('project discovery isolates immediate Apps and rejects ambiguous identities and foreign bindings', async t => {
  const root = await mkdtemp(path.join(tmpdir(), 'nexia-workspace-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const project = { id: '11111111-1111-4111-8111-111111111111' };
  const endpoint = 'http://localhost:8080';
  await bindWorkspace(root, { endpoint, project });
  const app = async (name, key) => {
    const directory = path.join(root, name);
    await mkdir(directory, { recursive: true });
    await writeFile(path.join(directory, 'nexia.json'), JSON.stringify({ schema_version: '2', runtime: 'laravel', app: { app_key: key } }));
    await writeFile(path.join(directory, 'composer.json'), JSON.stringify({ name: `example/${key}` }));
    return directory;
  };
  const people = await app('People', 'example-people');
  await app('Payroll', 'example-payroll');
  await app('.staging/Incomplete', 'example-hidden');
  await symlink(people, path.join(root, 'Linked'));
  await mkdir(path.join(people, 'src'));
  assert.equal((await findWorkspace(path.join(people, 'src'))).root, root);
  assert.equal(await resolveAppDirectory(root, 'example-people'), people);
  assert.equal(await resolveAppDirectory(path.join(people, 'src')), people);
  await assert.rejects(resolveAppDirectory(root), /Select an App/);
  assert.equal((await discoverApps(root)).apps.length, 2);
  await app('Duplicate', 'example-people');
  await app('Third', 'example-people');
  const discovered = await discoverApps(root);
  assert.deepEqual(discovered.apps.map(app => app.name), ['Payroll']);
  assert.equal(discovered.errors.length, 3);
  await app('example-payroll', 'another-app');
  await assert.rejects(resolveAppDirectory(root, 'example-payroll'), /Select an App/);
  await assert.rejects(bindWorkspace(root, { endpoint, project: { id: '22222222-2222-4222-8222-222222222222' } }), /already connected/);
  await assert.rejects(bindWorkspace(people, { endpoint, project }), /outside an App/);
});

test('App link cannot erase a project marker and project link rejects an App before login', async t => {
  const { execFile } = await import('node:child_process');
  const { promisify } = await import('node:util');
  const { fileURLToPath } = await import('node:url');
  const root = await mkdtemp(path.join(tmpdir(), 'nexia-workspace-link-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const project = { id: '11111111-1111-4111-8111-111111111111' };
  await bindWorkspace(root, { endpoint: 'http://127.0.0.1:1', project });
  const cli = fileURLToPath(new URL('../src/cli.js', import.meta.url));
  const options = { cwd: root, env: { ...process.env, NEXIA_CONFIG_HOME: path.join(root, 'private') } };
  await assert.rejects(promisify(execFile)(process.execPath, [cli, 'link'], options), /no longer a command/);
  assert.equal((await findWorkspace(root)).project_id, project.id);
  const app = path.join(root, 'people');
  await mkdir(app);
  await writeFile(path.join(app, 'nexia.json'), JSON.stringify({ schema_version: '2', runtime: 'laravel' }));
  await assert.rejects(promisify(execFile)(process.execPath, [cli, 'connect', project.id], { ...options, cwd: app }), /outside an App/);
});

test('project refresh replaces only intact managed content and leaves App repositories alone', async t => {
  const root = await mkdtemp(path.join(tmpdir(), 'nexia-guides-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const binding = { endpoint: 'http://localhost:8080', project: { id: '11111111-1111-4111-8111-111111111111', name: 'First' } };
  const workspace = await bindWorkspace(root, binding);
  const file = path.join(root, 'AGENTS.md');
  const original = await readFile(file, 'utf8');
  assert.deepEqual(await readdir(path.join(root, '.nexia')), ['project.json']);
  await assert.rejects(readFile(path.join(root, 'CLAUDE.md')), { code: 'ENOENT' });
  await mkdir(path.join(root, 'app'));
  const app = path.join(root, 'app/AGENTS.md');
  await writeFile(app, 'Local App instructions');
  await writeFile(file, 'Before\n' + original + 'After\n');
  await refreshProjectInstructions(workspace, { projectName: 'Second' });
  const revised = await readFile(file, 'utf8');
  assert.ok(revised.startsWith('Before\n<!-- NEXIA:START -->'));
  assert.ok(revised.includes('Project name: "Second"'));
  assert.ok(revised.endsWith('<!-- NEXIA:END -->\nAfter\n'));
  assert.equal(await readFile(app, 'utf8'), 'Local App instructions');
  await writeFile(file, revised.replace('## Workspace', '## Custom commands'));
  await refreshProjectInstructions(workspace, { projectName: 'Third' });
  assert.equal(await readFile(file, 'utf8'), revised.replace('## Workspace', '## Custom commands'));
});

test('one-time migration defaults to later and confirms before writing project instructions', async t => {
  const root = await mkdtemp(path.join(tmpdir(), 'nexia-migration-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const workspace = { root, project_id: '11111111-1111-4111-8111-111111111111', endpoint: 'http://localhost:8080' };
  await mkdir(path.join(root, '.nexia'));
  const file = path.join(root, 'AGENTS.md');
  await writeFile(file, 'Personal notes');
  let prompts = 0;
  const input = { interactive: true, choice: async (key, label, choices, initial) => {
    assert.equal(initial, 'later');
    assert.equal(await readFile(file, 'utf8'), 'Personal notes');
    await assert.rejects(readFile(path.join(root, 'CLAUDE.md')), { code: 'ENOENT' });
    assert.deepEqual(await readdir(path.join(root, '.nexia')), []);
    return ++prompts === 1 ? initial : 'ready';
  } };
  await refreshProjectInstructions(workspace, { input: { interactive: false } });
  assert.equal(await readFile(file, 'utf8'), 'Personal notes');
  await refreshProjectInstructions(workspace, { input });
  assert.equal(await readFile(file, 'utf8'), 'Personal notes');
  await refreshProjectInstructions(workspace, { input });
  const updated = await readFile(file, 'utf8');
  assert.ok(updated.startsWith('Personal notes'));
  assert.ok(updated.includes('<!-- NEXIA:START -->'));
  const [backup] = await readdir(path.join(root, '.nexia'));
  assert.equal(await readFile(path.join(root, '.nexia', backup, 'AGENTS.md'), 'utf8'), 'Personal notes');
  await refreshProjectInstructions(workspace, { input });
  assert.equal(await readFile(file, 'utf8'), updated);
  assert.equal(prompts, 2);
});

test('migration lists App instruction and design paths before consent and preserves their contents', async t => {
  const root = await mkdtemp(path.join(tmpdir(), 'nexia-app-guides-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const workspace = { root, project_id: '11111111-1111-4111-8111-111111111111', endpoint: 'http://localhost:8080' };
  await mkdir(path.join(root, '.nexia'));
  await writeFile(path.join(root, 'AGENTS.md'), 'Project notes');
  for (const folder of ['orders', 'notes', 'vendor', 'nested/app', 'sales']) {
    const dir = path.join(root, folder);
    await mkdir(dir, { recursive: true });
    if (folder !== 'notes') await writeFile(path.join(dir, 'nexia.json'), '{}');
    await writeFile(path.join(dir, 'AGENTS.md'), 'Private App notes');
  }
  await writeFile(path.join(root, 'orders/CLAUDE.md'), 'Custom UI');
  const docs = path.join(root, 'orders/docs');
  await mkdir(docs);
  for (const file of ['README.md', 'DOMAIN-MODEL.md', 'PAGES.md', 'PRIVATE.md']) {
    await writeFile(path.join(docs, file), 'Private design');
  }
  await symlink(docs, path.join(root, 'sales/docs'));
  await symlink('orders', path.join(root, 'linked'));
  await symlink('AGENTS.md', path.join(root, 'sales/CLAUDE.md'));
  const warnings = [];
  t.mock.method(console, 'warn', line => warnings.push(line));
  const paths = () => warnings.filter(line => line.startsWith('  ')).map(line => line.trim());
  await refreshProjectInstructions(workspace, { input: { interactive: false } });
  assert.deepEqual(paths(), []);
  const input = { interactive: true, choice: async () => {
    assert.deepEqual(paths(), [
      'orders/AGENTS.md', 'orders/CLAUDE.md', 'orders/docs/DOMAIN-MODEL.md',
      'orders/docs/PAGES.md', 'orders/docs/README.md', 'sales/AGENTS.md',
    ].map(file => path.normalize(file)));
    return 'ready';
  } };
  await refreshProjectInstructions(workspace, { input });
  assert.equal(await readFile(path.join(root, 'orders/AGENTS.md'), 'utf8'), 'Private App notes');
  assert.equal(await readFile(path.join(root, 'orders/CLAUDE.md'), 'utf8'), 'Custom UI');
  for (const file of ['README.md', 'DOMAIN-MODEL.md', 'PAGES.md', 'PRIVATE.md']) {
    assert.equal(await readFile(path.join(docs, file), 'utf8'), 'Private design');
  }
  assert.doesNotMatch(warnings.join(''), /Private App notes|Private design/);
  warnings.length = 0;
  await refreshProjectInstructions(workspace, { input });
  assert.deepEqual(warnings, []);
});
