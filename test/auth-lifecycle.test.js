import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';
import { mkdtemp, readFile, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { bindWorkspace } from '../src/workspace.js';

test('expired authentication can be inspected and cleared without deleting the project or sandbox', async t => {
  const root = await mkdtemp(path.join(tmpdir(), 'nexia-auth-lifecycle-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const calls = [];
  const server = http.createServer((request, response) => {
    calls.push(`${request.method} ${request.url}`);
    response.writeHead(401, { 'Content-Type': 'application/json' });
    response.end(JSON.stringify({ message: 'Unauthenticated' }));
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => server.close(resolve)));
  const endpoint = `http://127.0.0.1:${server.address().port}`;
  await bindWorkspace(root, { endpoint, project: { id: '11111111-1111-4111-8111-111111111111', name: 'Example' } });
  const binding = await readFile(path.join(root, '.nexia/project.json'), 'utf8');
  await writeFile(path.join(root, 'connection.json'), JSON.stringify({ endpoint, token: 'test-expired-token' }));
  await writeFile(path.join(root, 'AGENTS.md'), 'Developer-owned rules');
  const cli = fileURLToPath(new URL('../src/cli.js', import.meta.url));
  const options = { cwd: root, env: { ...process.env, NEXIA_CONFIG_HOME: root } };
  const result = await promisify(execFile)(process.execPath, [cli, 'status', '--json'], options);
  assert.equal(JSON.parse(result.stdout).authenticated, false);
  await promisify(execFile)(process.execPath, [cli, 'logout', '--yes'], options);
  assert.deepEqual(JSON.parse(await readFile(path.join(root, 'connection.json'), 'utf8')), { endpoint });
  assert.equal(await readFile(path.join(root, '.nexia/project.json'), 'utf8'), binding);
  assert.equal(await readFile(path.join(root, 'AGENTS.md'), 'utf8'), 'Developer-owned rules');
  assert.deepEqual(calls, ['GET /developer-api/connection', 'DELETE /developer-api/connection']);
});

for (const statusEndpoint of [true, false]) {
  test(`dev add polls the connected sandbox ${statusEndpoint ? 'with the status endpoint' : 'on an older server'}`, async t => {
    const root = await mkdtemp(path.join(tmpdir(), 'nexia-dev-add-'));
    t.after(() => rm(root, { recursive: true, force: true }));
    const project = { id: '11111111-1111-4111-8111-111111111111', name: 'Example' };
    const sandbox = '22222222-2222-4222-8222-222222222222';
    const operation = '33333333-3333-4333-8333-333333333333';
    const requests = [];
    let inspections = 0;
    let failPreparation = false;
    let stopping = false;
    const activity = [];
    const server = http.createServer(async (request, response) => {
      const endpoint = `http://127.0.0.1:${server.address().port}`;
      response.setHeader('Content-Type', 'application/json');
      if (request.method === 'GET' && request.url === '/developer-api/connection') {
        response.end(JSON.stringify({ status: 'connected', project, sandbox: {
          id: sandbox, status: 'active', workspace_url: endpoint, launch_url: `${endpoint}/projects/${project.id}/workspace`,
        } }));
      } else if (request.method === 'POST' && request.url === '/developer-api/v2/sandbox/apps/talent') {
        let body = '';
        for await (const chunk of request) body += chunk;
        requests.push(JSON.parse(body));
        activity.push('prepare');
        const failure = { status: 'failed', app: 'people', operation, message: '\x1b[31mPeople data could not be verified.' };
        response.end(JSON.stringify(failPreparation && !statusEndpoint ? failure : requests.length === 1 || failPreparation || stopping
          ? { status: 'pending', app: 'people', operation, ...(statusEndpoint ? { operation_status_available: true } : {}) }
          : { status: 'ready', ready: ['people', 'talent'], workspace_url: `${endpoint}/development/apps` }));
      } else if (request.method === 'GET' && request.url === `/developer-api/v2/sandbox/app-preparations/${operation}`) {
        inspections++;
        activity.push('status');
        response.end(JSON.stringify({ operation: { id: operation, developer_sandbox_id: sandbox,
          sandbox_release_id: '44444444-4444-4444-8444-444444444444',
          status: inspections === 1 ? 'completed' : 'failed', failure_code: inspections === 1 ? null : 'fixture_failed',
          ...(stopping ? { status: 'completed', stop_pending: true, message: 'Waiting for shutdown.' } : {}),
          ...(failPreparation ? { message: '\x1b[31mPeople data could not be verified.' } : {}) } }));
      } else {
        response.writeHead(404).end('{}');
      }
    });
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    t.after(() => new Promise(resolve => server.close(resolve)));
    const endpoint = `http://127.0.0.1:${server.address().port}`;
    await bindWorkspace(root, { endpoint, project });
    await writeFile(path.join(root, 'connection.json'), JSON.stringify({ endpoint, token: 'fixture-only' }));
    const cli = fileURLToPath(new URL('../src/cli.js', import.meta.url));
    const result = await promisify(execFile)(process.execPath, [cli, 'dev', 'add', 'talent'], {
      cwd: root, env: { ...process.env, NEXIA_CONFIG_HOME: root }, timeout: 20_000,
    });
    assert.equal(requests.length, 2);
    assert.match(requests[0].request_id, /^[0-9a-f-]{36}$/);
    assert.equal(requests[0].sandbox_id, sandbox);
    assert.equal(requests[0].retry_failed, false);
    assert.equal(requests[0].resume_stopped, true);
    assert.deepEqual(requests[1], { ...requests[0], resume_stopped: false });
    assert.match(result.stderr, /Preparing people/);
    assert.match(result.stderr, /Ready: people, talent/);
    assert.ok(result.stderr.includes(`${endpoint}/development/apps`));
    if (statusEndpoint) {
      assert.match(result.stderr, /Check: nexia dev add --operation/);
      const status = await promisify(execFile)(process.execPath, [cli, 'dev', 'add', '--operation', operation], {
      cwd: root, env: { ...process.env, NEXIA_CONFIG_HOME: root }, timeout: 20_000,
      });
      assert.equal(requests.length, 2);
      assert.equal(inspections, 2);
      assert.deepEqual(activity, ['prepare', 'status', 'prepare', 'status']);
      assert.match(status.stderr, /Sandbox App preparation: failed.*fixture_failed/);
    } else {
      assert.doesNotMatch(result.stderr, /nexia dev add --operation/);
      assert.deepEqual(activity, ['prepare', 'prepare']);
    }
    await promisify(execFile)(process.execPath, [cli, 'dev', 'add', 'talent', '--retry'], {
      cwd: root, env: { ...process.env, NEXIA_CONFIG_HOME: root }, timeout: 20_000,
    });
    assert.equal(requests.length, 3);
    assert.equal(requests[2].retry_failed, true);
    assert.equal(requests[2].resume_stopped, true);
    if (statusEndpoint) {
      stopping = true;
      const options = { cwd: root, env: { ...process.env, NEXIA_CONFIG_HOME: root }, timeout: 20_000 };
      const pending = await promisify(execFile)(process.execPath, [cli, 'dev', 'add', '--operation', operation], options);
      assert.match(pending.stderr, /stopping.*Waiting for shutdown/);
      await assert.rejects(promisify(execFile)(process.execPath, [cli, 'dev', 'add', 'talent'], options),
        error => /stopping.*Waiting for shutdown/.test(error.stderr));
      assert.equal(requests.length, 4);
      stopping = false;
    }
    failPreparation = true;
    await assert.rejects(promisify(execFile)(process.execPath, [cli, 'dev', 'add', 'talent'], {
      cwd: root, env: { ...process.env, NEXIA_CONFIG_HOME: root }, timeout: 20_000,
    }), error => {
      assert.match(error.stderr, /People data could not be verified\./);
      assert.doesNotMatch(error.stderr, /\x1b\[31mPeople/);
      return true;
    });
  });
}
