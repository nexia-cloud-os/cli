import test from 'node:test';
import assert from 'node:assert/strict';
import { createDevReporter, devFailure, devPanel, devTask, serverVersionRows } from '../src/dev-output.js';
import { displayWidth, plain } from '../src/terminal.js';

test('development output remains explicit without color', () => {
  const stream = { isTTY: false };
  assert.equal(devTask('people', 'success', 'Runtime ready', stream), '✓ people  DONE  Runtime ready');
  assert.equal(devTask('people', 'running', 'Building frontend', stream), '◆ people  PROCESSING  Building frontend');
  assert.equal(devTask('assets', 'warning', 'Run npm install', stream), '! assets  ACTION  Run npm install');
  assert.match(devPanel('Nexia development', [['Project', 'example'], ['Local', 'http://127.0.0.1:4310']], stream), /┌─ Nexia development ─+┐\n│ Project  example\s+│\n│ Local    http:\/\/127\.0\.0\.1:4310 │\n└─+┘/);
  const panel = devPanel('Nexia development', [
    ['', { formatted: devTask('startup', 'success', 'Found 27 Apps', stream) }],
    ['', { formatted: devTask('payroll', 'running', 'Runtime preparation queued…', stream) }],
    ['', { formatted: devTask('people', 'pending', 'Queued for development', stream) }],
  ], stream);
  assert.equal(new Set(panel.split('\n').map(displayWidth)).size, 1);
});

test('server versions use only the authenticated bounded platform contract', () => {
  assert.deepEqual(serverVersionRows({ core: '0.8.42', php_sdk: '0.9.3', react_sdk: '0.9.1' }), [
    ['Server Core', '0.8.42'], ['Core PHP SDK', '0.9.3'], ['Core React SDK (base)', '0.9.1'],
  ]);
  const platform = { core: '1.0.0', php_sdk: '2.3.0', react_sdk: '2.3.0' };
  assert.deepEqual(serverVersionRows({ ...platform, react_host: { sdk_version: '2.2.0' } }).at(-1), ['Browser React SDK', '2.2.0']);
  assert.equal(serverVersionRows({ ...platform, react_host: null }).at(-1)[1], 'unavailable');
  const php = [['2.0.0', '2.3.0'], ['3.0.0', '3.0.0']];
  assert.deepEqual(serverVersionRows({ ...platform, php_sdk_ranges: php }).slice(1, 3),
    [['Core PHP SDK', '2.3.0'], ['Supported PHP SDK', '2.0.0-2.3.0, 3.0.0']]);
  for (const ranges of [null, [], [php[1]], [php[0], php[0]], [['2.0.0', '3.0.0']], [php[0], ['3.0.0', '3.0.0\nFAKE']]]) {
    assert.deepEqual(serverVersionRows({ ...platform, php_sdk_ranges: ranges })[2], ['Supported PHP SDK', 'unavailable']);
  }
  const dual = { sdk_version: '3.1.0', sdk_ranges: [['2.0.0', '2.3.0'], ['3.0.0', '3.1.0']] };
  assert.deepEqual(serverVersionRows({ ...platform, react_host: dual }).at(-1), ['Supported React SDK', '2.0.0-2.3.0, 3.0.0-3.1.0']);
  assert.equal(serverVersionRows({ ...platform, react_host: { ...dual, sdk_ranges: [['2.0.0', '3.1.0']] } }).at(-1)[1], 'unavailable');
  assert.deepEqual(serverVersionRows(undefined), []);
  assert.deepEqual(serverVersionRows({ core: '\u001b[31msecret', php_sdk: '0.9.3', react_sdk: '0.9.1' }), []);
});

test('plain workspace URLs stay within the dashboard width and redraw height', () => {
  const previous = Object.fromEntries(['TERM_PROGRAM', 'WT_SESSION', 'KITTY_WINDOW_ID'].map(key => [key, process.env[key]]));
  const url = `https://developers.nexia.to/projects/${'a'.repeat(36)}/workspace?preview=http%3A%2F%2F127.0.0.1%3A4310`;
  try {
    delete process.env.WT_SESSION;
    delete process.env.KITTY_WINDOW_ID;
    for (const terminal of ['Apple_Terminal', 'unknown']) {
      process.env.TERM_PROGRAM = terminal;
      for (const columns of [55, 168]) {
        const writes = [];
        const stream = { isTTY: true, columns, rows: 52, write: value => writes.push(value) };
        const reporter = createDevReporter(() => {}, { stream, heartbeatMs: 0 });
        reporter.summary([['CLI version', '0.2.0-alpha.35'], ['Workspace', { link: url, label: 'Open workspace' }]]);
        const frame = writes.at(-1);
        const lines = frame.trimEnd().split('\n');
        assert.ok(lines.every(line => displayWidth(line) < columns));
        assert.ok(lines.map(plain).join('').replace(/[│\s]/g, '').includes(url));
        reporter.task('startup', 'success', 'Found 5 Apps');
        assert.equal(writes.at(-2), `\x1b[${lines.length}A\r\x1b[J`);
        assert.ok(writes.at(-1).trimEnd().split('\n').every(line => displayWidth(line) < columns));
        reporter.close();
      }
    }
  } finally {
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
});

test('server versions are inserted immediately after the CLI version', () => {
  const writes = [];
  const timers = { setInterval() { return { unref() {} }; }, clearInterval() {} };
  const stream = { isTTY: true, columns: 160, write(value) { writes.push(value); } };
  const reporter = createDevReporter(() => {}, { stream, heartbeatMs: 0, timers });
  reporter.summary([['CLI version', '0.2.0-alpha.21'], ['Project folder', '/project']]);
  reporter.summary(serverVersionRows({ core: '0.8.42', php_sdk: '0.9.3', react_sdk: '0.9.1' }), { after: 'CLI version' });
  reporter.summary([['Apps', 'payroll']]);
  const panel = plain(writes.at(-1));
  assert.ok(panel.indexOf('CLI version') < panel.indexOf('Server Core'));
  assert.ok(panel.indexOf('Core React SDK (base)') < panel.indexOf('Project folder'));
  reporter.close();
});

test('development failures are bounded unless verbose', () => {
  const error = new Error(Array.from({ length: 20 }, (_, index) => `line ${index} ${'x'.repeat(300)}`).join('\n'));
  const concise = devFailure(error);
  assert.ok(concise.split('\n').length <= 8);
  assert.match(concise, /rerun with --verbose/);
  assert.ok(concise.length < 2000);
  assert.ok(devFailure(error, { verbose: true }).length > concise.length);
});

test('TTY reporter redraws one boxed dashboard and times waiting and processing tasks', () => {
  const output = [], writes = [];
  let tick = 0, callback;
  const timers = { setInterval(fn) { callback = fn; return { unref() {} }; }, clearInterval() {} };
  const stream = { isTTY: true, write(value) { writes.push(value); } };
  const reporter = createDevReporter(line => output.push(line), { stream, now: () => tick, heartbeatMs: 1000, timers });
  reporter.summary([['App', 'people']]);
  reporter.task('people', 'pending', 'Runtime preparation queued');
  reporter.task('people', 'pending', 'Runtime preparation queued');
  tick = 1500; callback();
  assert.match(writes.at(-1), /WAITING.*1s elapsed/);
  reporter.task('people', 'running', 'Building frontend');
  tick = 3000; callback();
  reporter.task('people', 'success', 'Frontend ready');
  reporter.close();
  assert.equal(output.length, 0);
  assert.match(writes.join(''), /PROCESSING.*1s elapsed/);
  assert.match(writes.at(-1), /DONE/);
  assert.ok(writes.filter(value => value.includes('\x1b[J')).length >= 2);
});

test('TTY reporter can retain its dashboard while an interactive picker is open', () => {
  const writes = [];
  const timers = { setInterval() { return { unref() {} }; }, clearInterval() {} };
  const stream = { isTTY: true, write(value) { writes.push(value); } };
  const reporter = createDevReporter(() => {}, { stream, heartbeatMs: 0, timers });
  reporter.summary([['CLI version', '0.2.0-alpha.15 · up to date']]);
  const beforePause = writes.length;
  reporter.pause({ retain: true });
  assert.equal(writes.length, beforePause);
  reporter.resume();
  assert.match(writes.at(-1), /CLI version/);
  reporter.close();
});

test('TTY reporter keeps bounded details below the status box', () => {
  const term = process.env.TERM, noColor = process.env.NO_COLOR;
  process.env.TERM = 'xterm-256color';
  delete process.env.NO_COLOR;
  const writes = [];
  const stream = { isTTY: true, columns: 180, rows: 30, write(value) { writes.push(value); } };
  try {
    const reporter = createDevReporter(() => {}, { stream, heartbeatMs: 0 });
    reporter.summary([['CLI version', '0.2.0-alpha.16 · up to date']]);
    reporter.failure('people', new Error('Automatic development resume was not confirmed because the acknowledgement was not confirmed.'), {
      summary: 'Restart nexia dev required',
      next: 'Resolve the error, then restart nexia dev.',
    });
    reporter.message('people', `[build warning] ${'mixed static and dynamic imports '.repeat(8)}`);
    const frame = writes.at(-1), text = frame.split('\n').map(plain).join('\n');
    assert.ok(text.indexOf('Nexia development') < text.indexOf('Details'));
    assert.ok(text.indexOf('Details') < text.indexOf('[build warning]'));
    assert.match(text, /Details · resolve FAILED items first/);
    assert.match(text, /people  FAILED  Restart nexia dev required/);
    assert.match(text, /\n✕ people  Automatic development resume was not confirmed/);
    assert.match(text, /\n! people  \[build warning\]/);
    assert.doesNotMatch(text.slice(text.indexOf('Details')), /^[│└]/m);
    assert.match(frame, /\x1b\[1mpeople\x1b\[0m/);
    assert.match(frame, /\x1b\[33m\[build warning\]/);
    assert.ok(text.split('\n').every(line => line.length <= 120));
    reporter.close();
  } finally {
    process.env.TERM = term;
    if (noColor === undefined) delete process.env.NO_COLOR;
    else process.env.NO_COLOR = noColor;
  }
});

test('resolved App failures disappear while build warnings remain', () => {
  const writes = [];
  const timers = { setInterval() { return { unref() {} }; }, clearInterval() {} };
  const stream = { isTTY: true, columns: 160, rows: 30, write(value) { writes.push(value); } };
  const reporter = createDevReporter(() => {}, { stream, heartbeatMs: 0, timers });
  reporter.message('people', '[build warning] chunk placement is unchanged');
  reporter.failure('people', new Error('[SDK_VERSION_MISMATCH] Failed step: PHP dependencies.'));
  assert.match(plain(writes.at(-1)), /resolve FAILED items first/);
  assert.equal(reporter.resolve('people'), true);
  reporter.task('people', 'success', 'Runtime preparation confirmed; previous failure resolved');
  const resolved = plain(writes.at(-1));
  assert.match(resolved, /build warning/);
  assert.match(resolved, /DONE.*previous failure resolved/);
  assert.doesNotMatch(resolved, /SDK_VERSION_MISMATCH|resolve FAILED items first/);
  reporter.close();
});

test('non-TTY output appends an explicit resolution after a prior failure', () => {
  const output = [];
  const reporter = createDevReporter(value => output.push(value), { stream: { isTTY: false } });
  reporter.message('people', '[SDK_VERSION_MISMATCH] Failed step: PHP dependencies.', { failure: true });
  const resolved = reporter.resolve('people');
  reporter.task('people', 'success', resolved
    ? 'Runtime preparation confirmed; previous failure resolved'
    : 'Runtime preparation confirmed');
  assert.match(plain(output.at(-1)), /✓ people\s+DONE\s+Runtime preparation confirmed; previous failure resolved/);
  reporter.close();
});

test('catalog failure keys and character limits survive a narrow terminal', async () => {
  const { preparationFailureDetails } = await import('../src/preparation-failure.js');
  const output = [];
  const reporter = createDevReporter(line => output.push(line), { stream: { isTTY: false, columns: 55 }, heartbeatMs: 0 });
  const key = 'payroll.approval.presets.payroll_adjustment_request.description';
  reporter.failure('payroll', new Error('Preparation failed\n' + preparationFailureDetails({
    code: 'CATALOG_VALIDATION_FAILED', stage: 'catalog', issues: [{
      field: 'catalog.translations.en.' + key, rule: 'too_long', limit: 2000, actual: 2001,
    }],
  })), { next: 'Fix the translation, then run nexia check.' });
  const details = output.slice(1).join('\n').split('\n').map(line => line.replace(/^[✕→] payroll  /, '')).join('');
  assert.ok(details.includes('maximum 2000 characters; actual 2001'));
  assert.ok(details.includes('[too_long] resources/lang/en.json · ' + key));
  reporter.close();
});

test('live frames reserve the cursor row even with overflowing details or summary', () => {
  for (const rows of [1, 10, 40]) {
    const writes = [];
    const reporter = createDevReporter(() => {}, { stream: { isTTY: true, columns: 173, rows, write: value => writes.push(value) }, heartbeatMs: 0 });
    reporter.summary(Array.from({ length: 11 }, (_, i) => [`Field ${i}`, 'value']));
    for (const name of ['startup', 'workspace', 'payroll', 'people', 'time-absence']) reporter.task(name, 'running', 'Preparing');
    for (let i = 0; i < 50; i++) reporter.message('people', `detail ${i}`);
    for (const frame of writes.filter(value => !value.startsWith('\x1b['))) {
      assert.ok(frame.split('\n').length <= Math.max(2, rows), `frame overflow in ${rows} rows`);
    }
    reporter.close();
  }
});

test('long failure diagnostics are retained once below the final dashboard', () => {
  for (const isTTY of [false, true]) {
    const output = [];
    const reporter = createDevReporter(value => output.push(value), {
      stream: { isTTY, columns: 60, rows: 10, write: value => output.push(value) }, heartbeatMs: 0,
    });
    const headline = `Sandbox error: ${'long diagnostic '.repeat(30)}renew after checking status`;
    const lines = Array.from({ length: 20 }, (_, i) => `diagnostic-${i}`);
    reporter.failure('dev', new Error([headline, ...lines].join('\n')));
    reporter.task('other', 'running', 'Preparing');
    reporter.close();
    const text = output.map(value => value.split('\n').map(plain).join('\n')).join('\n');
    const unwrapped = text.replace(/✕ dev  /g, '').replace(/\n/g, '');
    assert.ok(unwrapped.includes(headline));
    for (const line of lines) assert.ok(text.includes(line));
    reporter.close();
  }
});


test('structured preparation failures are red and never printed above the live dashboard', () => {
  const output = [];
  const previous = { NO_COLOR: process.env.NO_COLOR, TERM: process.env.TERM };
  delete process.env.NO_COLOR; process.env.TERM = 'xterm';
  try {
    const reporter = createDevReporter(() => {}, {
      stream: { isTTY: true, columns: 120, rows: 40, write: value => output.push(value) }, heartbeatMs: 0,
    });
    reporter.task('payroll', 'error', 'Migration required');
    reporter.message('payroll', '[DATABASE_MIGRATION_REQUIRED] Run nexia db migrate.', { failure: true });
    const frame = output.at(-1);
    assert.match(frame, /\x1b\[31m\[DATABASE_MIGRATION_REQUIRED\]/);
    assert.equal(plain(frame).split('[DATABASE_MIGRATION_REQUIRED]').length - 1, 1);
    assert.ok(output.every(value => !plain(value).startsWith('Details')));
    reporter.close();
    assert.equal(plain(output.at(-1)).split('[DATABASE_MIGRATION_REQUIRED]').length - 1, 1);
  } finally {
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key]; else process.env[key] = value;
    }
  }
});

test('verbose development failure identifies the request and platform status', () => {
  const output = [];
  const reporter = createDevReporter(line => output.push(line), { stream: { isTTY: false }, heartbeatMs: 0 });
  const error = Object.assign(new Error('Platform HTTP 409: Conflict'), {
    platformRequest: 'POST /developer-api/v2/runtime-operations/example/source', platformStatus: 'runtime_inactive',
  });
  reporter.failure('trial', error, { verbose: true });
  reporter.close();
  assert.match(output.join('\n'), /Request: POST \/developer-api\/v2\/runtime-operations\/example\/source/);
  assert.match(output.join('\n'), /Status: runtime_inactive/);
});

test('source update diagnostics retain candidate identity and complete failure text in piped output', async () => {
  const { sourceUpdateFailureDetails } = await import('../src/preparation-failure.js');
  const id = '11111111-1111-4111-8111-111111111111';
  const revision = '22222222-2222-4222-8222-222222222222';
  const updateId = '33333333-3333-4333-8333-333333333333';
  const diagnostic = { kind: 'runtime_error', file: 'src/Failure.php', line: 42, message: 'x'.repeat(1300) + ' end-of-failure' };
  const value = sourceUpdateFailureDetails({ id: updateId, operation_id: id, source_revision_id: revision,
    failure: { code: 'PREPARATION_FAILED', stage: 'source', diagnostic } },
  { id, source_revision_id: id, diagnostic_path: `/projects/${id}/development?operation=${id}#operation-${id}` }, 'https://developers.example.com');
  const output = [];
  const reporter = createDevReporter(value => output.push(value), { stream: { isTTY: false, columns: 40 }, heartbeatMs: 0 });
  reporter.message('time-absence', value, { failure: true, verbose: true });
  reporter.close();
  const text = output.join('\n').split('\n').map(plain).join('\n');
  assert.ok(text.includes(`Operation: ${id}`));
  assert.ok(text.includes(`Source update: ${updateId}`));
  assert.ok(text.includes(`Failed source revision: ${revision}`));
  assert.ok(text.includes('end-of-failure'));
  assert.ok(text.includes(`https://developers.example.com/projects/${id}/development?operation=${id}#operation-${id}`));
  assert.ok(!text.includes('[truncated]'));
});
