import test from 'node:test';
import assert from 'node:assert/strict';
import { recentSubmissions, selectSubmission, formatSubmissions, formatSubmission } from '../src/submissions.js';

test('recent submissions support paging, selection and noninteractive listing without writes', async t => {
  const original = globalThis.fetch;
  t.after(() => { globalThis.fetch = original; });
  const project = { id: '11111111-1111-4111-8111-111111111111', name: 'Example' };
  const id = '22222222-2222-4222-8222-222222222222';
  const config = { endpoint: 'https://example.test', token: 'test', project };
  const calls = [];
  globalThis.fetch = async (url, options) => {
    calls.push({ url, options });
    const page = Number(new URL(url).searchParams.get('page'));
    return new Response(JSON.stringify({ project, page, has_more: page === 1, submissions: [
      { id, app: { name: 'People' }, tag: `v1.0.${page}`, status: 'review_pending', created_at: '2026-10-14T00:00:00Z' },
    ] }), { headers: { 'Content-Type': 'application/json' } });
  };
  let count = 0;
  const selected = await selectSubmission(config, { interactive: true, choice: async (key, title, choices) => {
    assert.match(title, /Example/);
    assert.match(choices[0].label, /People.*v1\.0\./);
    return count++ === 0 ? 'next' : id;
  } });
  assert.equal(selected.id, id);
  assert.equal(new URL(calls[1].url).searchParams.get('page'), '2');
  const listed = await selectSubmission(config, { interactive: false });
  assert.ok(listed.list);
  assert.match(formatSubmissions(listed.list), /nexia submit list --page 2/);
  assert.ok(calls.every(call => call.options.method === 'GET'));
  await assert.rejects(recentSubmissions(config, { page: 0 }), /--page/);
  await assert.rejects(recentSubmissions({ ...config, project: { id: 'another-project' } }), /Invalid submission list/);
});

test('submission receipts distinguish new, reused and older-server acknowledgements', () => {
  const submission = { id: 'receipt-id', tag: 'v1.0.0', status: 'waiting' };
  assert.match(formatSubmission({ submission, submission_reused: true }), /Already submitted.*no new submission/);
  assert.match(formatSubmission({ submission, submission_reused: false }), /Submission received for review/);
  assert.doesNotMatch(formatSubmission({ submission }), /Already submitted|Submission received/);
});

test('dashboard inventory warnings are nonblocking and do not claim route or permission safety', () => {
  const submission = { id: 'receipt-id', tag: 'v1.0.0', status: 'succeeded' };
  const review = { status: 'ready_for_human_review', ready_for_human_review: true, checks: [] };
  const baseline = formatSubmission({ submission, review });
  assert.doesNotMatch(baseline, /Dashboard route inventory/);
  const advisory = { scope: 'inventory_only', missing: [
    { key: 'inventory.overview.read', kind: 'source', path: '/api/inventory/dashboard/overview/total' },
    { key: 'inventory.overview.read', kind: 'widget', path: '/api/inventory/widget' },
    { key: 'private secret', kind: 'source', path: '/api/test' },
    { key: 'inventory.read', kind: 'source', path: '/api/test?token=secret' },
  ], omitted: 2 };
  const output = formatSubmission({ submission, review: { ...review, dashboard_route_advisory: advisory } });
  assert.match(output, /route order, parameter bindings and permissions are not verified/);
  assert.match(output, /inventory.overview.read \(source\).*absent from the route inventory/);
  assert.match(output, /inventory.overview.read \(widget\)/);
  assert.match(output, /warnings omitted: 2/);
  assert.match(output, /Await administrator review/);
  assert.doesNotMatch(output, /private secret|token=secret/);
  assert.match(formatSubmission({ submission, review: { ...review, dashboard_route_advisory: { scope: 'inventory_only', missing: [] } } }), /not verified/);
  assert.match(formatSubmission({ submission, review: { ...review, dashboard_route_advisory: { scope: 'unavailable' } } }), /unavailable/);
  assert.equal(formatSubmission({ submission, review: { ...review, dashboard_route_advisory: { scope: 'future' } } }), baseline);
});

test('submission guidance follows state without suggesting unsafe retries or claiming deployment', () => {
  const result = (status, extra = {}) => formatSubmission({ submission: { id: 'receipt-id', tag: 'v1.0.0', status, ...extra } });
  for (const status of ['waiting', 'queued', 'building', 'running']) {
    assert.match(result(status), /do not submit again/);
    assert.doesNotMatch(result(status), /new version tag|submit retry/);
  }
  assert.doesNotMatch(result('failed', { retryable: true }), /nexia submit retry/);
  assert.match(result('failed', { retryable: true, retry_ready: true }), /nexia submit retry receipt-id/);
  assert.doesNotMatch(result('failed', { retryable: false }), /nexia submit retry/);
  assert.match(result('needs_review'), /Keep developing with nexia dev/);
  assert.match(result('succeeded'), /Automatic checks passed\. Await administrator review/);
  assert.doesNotMatch(result('succeeded'), /Approved|Published|deployment/);
  assert.match(result('approved'), /Await administrator publication/);
  assert.match(result('published'), /does not confirm deployment or installation/);
  for (const status of ['rejected', 'cancelled']) assert.match(result(status), /new version tag/);
  assert.match(result('future-state'), /Inspect the current submission/);
});

test('submission failure identifies the observed stage and cause without exposing arbitrary detail', () => {
  const submission = { id: 'receipt-id', tag: 'v1.0.0', status: 'failed', failure: 'artifact_execution_unconfirmed',
    retry_blocked_reason: 'worker_reconciliation', failure_detail: { phase: 'assembly', code: 'artifact_execution_unconfirmed',
      stage: 'build', diagnostic: 'process_timeout', exit_code: 124, action: 'await_reconciliation', raw_output: 'private secret' } };
  const output = formatSubmission({ submission });
  assert.match(output, /Failure phase: assembly/);
  assert.match(output, /Failure stage: build/);
  assert.match(output, /build process timed out/);
  assert.match(output, /Exit code: 124/);
  assert.match(output, /confirm that the previous execution stopped/);
  assert.doesNotMatch(output, /private secret/);
  const unknown = formatSubmission({ submission: { ...submission, failure_detail: { phase: 'private secret', code: 'private secret',
    stage: 'private secret', diagnostic: 'private secret', action: 'private secret', exit_code: -1 } } });
  assert.doesNotMatch(unknown, /private secret|Exit code/);
  const failedUnknown = formatSubmission({ submission: { ...submission, failure_detail: {
    code: 'artifact_execution_failed', diagnostic: 'unknown' } } });
  assert.match(failedUnknown, /build failed; the platform did not provide a specific cause/);
  const oldServer = formatSubmission({ submission: { ...submission, failure_detail: undefined } });
  assert.match(oldServer, /cause is unknown/);
  const unavailable = formatSubmission({ submission: { ...submission, failure_detail: { stage: 'images', diagnostic: 'process_unavailable' } } });
  assert.match(unavailable, /Failure stage: images/);
  assert.match(unavailable, /could not be started/);
});

test('image cleanup failure does not change the review outcome', () => {
  const output = formatSubmission({ submission: { id: 'receipt-id', tag: 'v1.0.0', status: 'succeeded',
    cleanup: { status: 'failed', reason: 'registry_error' } } });
  assert.match(output, /Automatic checks passed\. Await administrator review/);
  assert.match(output, /Image cleanup: failed due to a registry error/);
  assert.match(output, /does not change the review result/);
  assert.doesNotMatch(output, /Failure:|failed checks|correct the source/);
  const removed = formatSubmission({ submission: { id: 'receipt-id', tag: 'v1.0.0', status: 'failed', cleanup: { status: 'removed', reason: null } } });
  assert.match(removed, /Image cleanup: removed/);
});

test('status includes check progress and review notes, with terminal control characters removed', () => {
  const result = { submission: { id: 'receipt-id', tag: 'v1.0.0', status: 'built' },
    build: { review_note: '\u001b[31mFix permissions\u001b[0m' },
    review: { status: 'checks_incomplete', ready_for_human_review: false,
      checks: [{ key: 'app_php_tests', title: 'App PHP tests', status: 'failed' }],
      analysis_progress: { completed: 2, total: 4 } } };
  const output = formatSubmission(result);
  assert.match(output, /App PHP tests: failed/);
  assert.match(output, /Analysis: 2\/4/);
  assert.match(output, /Review note: Fix permissions/);
  assert.doesNotMatch(output, /\u001b/);
  assert.match(output, /Checks are incomplete/);
  result.review.ready_for_human_review = true;
  assert.match(formatSubmission(result), /Await administrator review/);
});


test('preflight retry guidance waits for corrected toolchain and preserves submission identity', () => {
  const submission = { id: 'original-id', tag: 'v1.0.0', status: 'failed', failure: 'test_recipe_mismatch',
    retryable: true, retry_ready: false, retry_blocked_reason: 'artifact_toolchain_not_ready' };
  const blocked = formatSubmission({ submission });
  assert.match(blocked, /stopped before execution/);
  assert.match(blocked, /No App code change or new tag is needed/);
  assert.match(blocked, /correction is pending/);
  assert.doesNotMatch(blocked, /nexia submit retry/);
  assert.match(blocked, /nexia submit status original-id/);
  const ready = formatSubmission({ submission: { ...submission, retry_ready: true, retry_blocked_reason: null } });
  assert.match(ready, /nexia submit retry original-id/);
  assert.match(ready, /no administrator approval required/);
  assert.doesNotMatch(ready, /correction is pending/);
});
test('completed failed checks offer a new immutable attempt only when the server confirms readiness', () => {
  const submission = { id: 'receipt-id', tag: 'v1.0.0', status: 'built', retryable: true, retry_kind: 'toolchain_rebuild', retry_ready: true };
  assert.match(formatSubmission({ submission }), /nexia submit retry receipt-id/);
  assert.match(formatSubmission({ submission }), /previous results are preserved/);
  for (const retry_ready of [false, undefined]) {
    const output = formatSubmission({ submission: { ...submission, retry_ready } });
    assert.match(output, /not ready/);
    assert.doesNotMatch(output, /nexia submit retry/);
  }
});

test('assembly reconciliation waits without replacing the submission or suggesting a premature retry', () => {
  const submission = { id: 'original-id', tag: 'v1.0.0', status: 'failed', failure: 'assembly_failed',
    retry_blocked_reason: 'worker_reconciliation' };
  for (const retryable of [false, true]) {
    for (const retry_ready of [false, true, undefined]) {
      const output = formatSubmission({ submission: { ...submission, retryable, retry_ready } });
      assert.match(output, /Failure: assembly_failed/);
      assert.match(output, /verifying whether the previous build execution has stopped/);
      assert.match(output, /do not create a new tag or duplicate submission/);
      assert.match(output, /nexia submit status original-id/);
      assert.doesNotMatch(output, /nexia submit retry|correct the source|submit a new version tag/);
    }
  }
  const ready = formatSubmission({ submission: { ...submission, retryable: true, retry_ready: true,
    retry_kind: 'assembly_rebuild', retry_blocked_reason: null,
    failure_detail: { diagnostic: 'worker_lease_expired', action: 'retry_existing' } } });
  assert.match(ready, /Retry the existing submission: nexia submit retry original-id/);
  assert.doesNotMatch(ready, /submit a new version tag/);
  const codeFailure = formatSubmission({ submission: { ...submission, retryable: false, retry_blocked_reason: null } });
  assert.match(codeFailure, /correct the source, and submit a new version tag/);
});


test('submission failures show bounded reasons and human review never asks for development recovery', () => {
  const submission = { id: '22222222-2222-4222-8222-222222222222', status: 'failed', tag: 'v1.0.0' };
  const output = formatSubmission({ submission, review: { status: 'checks_incomplete', checks: [
    { key: 'source_integrity', status: 'failed', details: { stage: 'source', reason: 'source_invalid', failure_code: 'private SQL secret' } },
  ] } });
  assert.match(output, /source_invalid/);
  assert.doesNotMatch(output, /private SQL secret/);
  assert.match(output, /new version tag/);
  const waiting = formatSubmission({ submission: { ...submission, status: 'needs_review' } });
  assert.match(waiting, /Keep developing with nexia dev/);
  assert.doesNotMatch(waiting, /nexia recover/);
});


test('submission migration history failures identify each changed or removed file', () => {
  const output = formatSubmission({ submission: { id: '22222222-2222-4222-8222-222222222222', status: 'failed', tag: 'v2.0.0' }, review: { checks: [{ key: 'migration_history', status: 'failed', details: { findings: [{ migration: '001_employees', reason: 'changed' }, { migration: '002_sites', reason: 'removed' }] } }] } });
  assert.match(output, /001_employees.php: changed since publication/);
  assert.match(output, /002_sites.php: removed since publication/);
});

test('migration compatibility failures show the affected table and column', () => {
  const output = formatSubmission({submission: {id: 'test', status: 'built'}, review: {checks: [
    {key: 'migration_compatibility', status: 'failed', details: {findings: [
      {table: 'records', column: 'name', reason: 'column_removed'},
      {table: 'records', column: null, reason: 'row_count_decreased'},
    ]}},
  ]}});
  assert.match(output, /records\.name: column_removed/);
  assert.match(output, /records: row_count_decreased/);
});


test('published seeder changes identify original version, file and hashes without blocking development', () => {
  const output = formatSubmission({ submission: { id: '22222222-2222-4222-8222-222222222222', status: 'failed', tag: 'v2.0.0' }, review: { checks: [{ key: 'migration_history', status: 'failed', details: { findings: [
    { kind: 'seed_version', version: 1, release_version: '1.0.0', reason: 'changed', files: ['src/Database/Seeders/Defaults.php', '../secret'], published_sha256: 'a'.repeat(64), source_digest: 'b'.repeat(64) },
  ] } }] } });
  assert.match(output, /Seeding version 1/);
  assert.match(output, /1.0.0/);
  assert.match(output, /src\/Database\/Seeders\/Defaults.php/);
  assert.match(output, /a{64}/);
  assert.doesNotMatch(output, /secret/);
  assert.match(output, /no administrator permission is needed/i);
});


test('registry and App build failures show actionable fixed causes', () => {
  const messages = {
    registry_empty_image: /no filesystem layer/,
    registry_access_denied: /does not have access/,
    registry_authentication_failed: /could not authenticate/,
    app_manifest_invalid: /valid version 2 nexia\.json/,
    frontend_contract_missing: /dist\/frontend\/nexia-host\.json/,
    worker_lease_expired: /worker stopped responding or timed out/,
  };
  for (const [diagnostic, message] of Object.entries(messages)) {
    const output = formatSubmission({submission:{id:'test',tag:'v1.0.0',status:'failed',
      failure_detail:{phase:'assembly',stage:'build',diagnostic}}});
    assert.match(output,message);
  }
});

test('computed imports show a bounded location instead of suggesting a toolchain retry', () => {
  const code = 'DYNAMIC_IMPORT_UNRESOLVED';
  const location = { code, file: 'frontend/assets/pdf.js', line: 45, column: 100473, expression: 'import(this.workerSrc)' };
  const submission = { id: 'id', tag: 'v1', status: 'failed', retryable: false,
    check_details: { app_frontend_tests: location, artifact_integrity: { frontend_styles: { status: 'passed', stylesheets: 1 } } }, failure_detail: { code, phase: 'frontend_compatibility', action: 'fix_import' } };
  const text = formatSubmission({ submission });
  assert.match(text, /Frontend styles: passed/);
  assert.match(text, /pdf.js:45:100473/);
  assert.match(text, /import\(this\.workerSrc\)/);
  assert.match(text, /DYNAMIC_IMPORT_UNRESOLVED/);
  assert.match(text, /fixed paths/);
  assert.doesNotMatch(text, /correction is pending|Action: Wait/);
  location.file = 'frontend/../private.js';
  assert.doesNotMatch(formatSubmission({ submission }), /private.js/);
});

test('submission guidance explains missing modules, CSS findings and unrelated setup failures', () => {
  const code = 'FRONTEND_MODULE_MISSING';
  const submission = { status: 'failed', id: 'a', failure_detail: { phase: 'frontend_compatibility', code },
    check_details: { app_frontend_tests: { code, file: 'frontend/index.js', specifier: './part.js' },
      artifact_integrity: { frontend_styles: { status: 'failed', findings: [{ file: 'frontend/app.css', code: 'external_style_asset' }] } } } };
  const text = formatSubmission({ submission });
  assert.match(text, /Module: .\/part.js/);
  assert.match(text, /filename case/);
  assert.match(text, /frontend\/app.css.*relative CSS URL/);
  assert.doesNotMatch(text, /undefined:undefined/);
  submission.check_details.artifact_integrity.frontend_styles = {status: 'error'};
  assert.match(formatSubmission({ submission }), /CSS inspection did not complete/);
});

test('updated inspection and frontend setup report distinct next steps', () => {
  const submission = { id: 'receipt-id', status: 'failed', retryable: true, retry_ready: true,
    failure_detail: { code: 'DYNAMIC_IMPORT_UNRESOLVED', action: 'retry_existing' } };
  const retry = formatSubmission({ submission });
  assert.match(retry, /nexia submit retry receipt-id/);
  assert.doesNotMatch(retry, /submit a new version tag/);
  const setup = formatSubmission({ submission: { ...submission, failure_detail: null }, review: {checks: [
    {key: 'app_frontend_tests', status: 'error', details: {reason: 'preparation', stage: 'frontend_dependency_image'}},
    {key: 'platform_tests', status: 'blocked', details: {reason: 'prerequisite_failed'}},
  ]} });
  assert.match(setup, /npm ci --ignore-scripts/);
  assert.match(setup, /did not run/);
});

test('source capacity failures point to local checks and a new tag', () => {
  const output = formatSubmission({ submission: { id: 'example', tag: 'v1.0.0', status: 'failed', retryable: false,
    failure: 'source_size_limit', failure_detail: { phase: 'source', code: 'source_size_limit', action: 'reduce_source' } } });
  assert.match(output, /24 MiB/);
  assert.match(output, /nexia check/);
  assert.match(output, /new version tag/);
  assert.doesNotMatch(output, /access permissions|submit retry/);
});
