import { request } from './connection.js';
import { InputError } from './commands.js';
import { message } from './input.js';
import { plain } from './terminal.js';

const sourceGuidance = {
  php_sdk_binding_mismatch: 'Check the Laravel SDK requirement and lock against the tested runtime. If both match, ask support to verify the Core and Manager SDK versions.',
  sdk_unsupported: 'Select supported Laravel and React SDK releases, regenerate the locks and submit a new version tag.',
  source_file_limit: 'A source file exceeds 2 MiB.',
  source_count_limit: 'The snapshot contains more than 2,000 files.',
  source_size_limit: 'Original source exceeds 24 MiB.',
  source_transfer_limit: 'Packed source exceeds 16 MiB.',
  source_archive_limit: 'The full GitHub download exceeds 64 MiB.',
  source_tree_limit: 'The GitHub listing is incomplete or exceeds 10,000 entries.',
  source_storage_unavailable: 'The platform could not store or verify the source. Keep this submission.',
};

const frontendGuidance = {
  DYNAMIC_IMPORT_UNRESOLVED: "Nexia cannot verify a runtime import path. Use fixed paths for every branch, including library fallbacks.",
  WORKER_INTEGRITY_MISMATCH: "The Worker is missing or its hash changed. Rebuild the Worker and App together without editing generated files.",
  WORKER_NOT_STANDALONE: "The Worker references another module or Worker. Bundle its dependencies into one file.",
  FRONTEND_MODULE_MISSING: "A referenced file is missing from dist/frontend. Check the relative path, filename case and emitted chunks.",
  FRONTEND_EXTERNAL_IMPORT: "The host does not provide this import. Include the dependency in the App bundle and remove it from external modules.",
  FRONTEND_SYNTAX_ERROR: "The emitted JavaScript is not valid module syntax. Check the indicated position and the build target.",
  SDK_VERSION_MISMATCH: "Check the SDK ranges reported by the host. Align @nexia/sdk in package.json and package-lock.json and run npm ci.",
  FRONTEND_MANIFEST_INVALID: "nexia-host.json does not match the App or its output. Check the App key and regenerate the manifest with the SDK build.",
  FRONTEND_IMPORT_LIMIT: "A host module exceeds 2,048 imported names. Remove unused imports and re-exports.",
};

const checkGuidance = {
  frontend_toolchain: "The frontend test environment could not be verified. Keep this submission and share its ID with support if the issue persists.",
  frontend_source: "Test input preparation stopped. Check the submitted tag and whether package.json and package-lock.json are included.",
  frontend_dependency_image: "Test image creation stopped. Check dependency installation output and try npm ci --ignore-scripts locally.",
  frontend_image_verification: "Test image verification stopped. Provide the submission ID to support before changing App code.",
  frontend_inspection: "Inspection of the generated bundle stopped before tests ran. Check dist/frontend and share the submission ID if no cause is shown.",
  frontend_runner: "The frontend test runner did not start normally. Inspect the test output before changing the bundle.",
  test_setup: "Test setup stopped before execution. Inspect the build output and dependency installation. If no cause is shown, share the submission ID with support.",
  test_exit: "The test command returned a failure. Inspect the first failing test in the output and reproduce it locally.",
  timeout: "The check exceeded its time limit. Check for a stalled task or an external service dependency.",
  output_limit: "The output limit was reached. Reduce verbose logs and run the test locally to see the complete result.",
  not_run: "This check did not run. Resolve the earlier failure first.",
};

const styleGuidance = {
  invalid_property_registration: "Check the syntax, inherits and initial-value declarations in @property.",
  host_property_mismatch: "Remove the conflicting @property definition and use the host definition.",
  unsupported_global_rule: "Remove unsupported global CSS rules and scope styles to the App.",
  external_style_asset: "Bundle the asset and use a relative CSS URL.",
  global_root_selector: "Replace :root or :host selectors with an App class.",
  invalid_stylesheet: "Check CSS syntax in the emitted stylesheet.",
};

export async function recentSubmissions(config, { page = 1, appId } = {}) {
  if (!Number.isInteger(page) || page < 1 || page > 10000) throw new InputError('--page must be between 1 and 10000.');
  const query = new URLSearchParams({ page: String(page), ...(appId ? { app_id: appId } : {}) });
  const result = await request(config, `v2/submissions?${query}`);
  if (!Array.isArray(result?.submissions) || result.page !== page || typeof result.has_more !== 'boolean'
    || result.project?.id !== config.project.id
    || result.submissions.some(row => !/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(row.id || '')
      || !['tag', 'status', 'created_at'].every(key => typeof row[key] === 'string'))) throw new Error('Invalid submission list response.');
  return result;
}

const label = row => plain(`${row.app?.name || row.app?.key || 'App'} · ${row.tag} · ${row.status} · ${row.created_at}`);
export function formatSubmissions(result) {
  if (!result.submissions.length) return message('No submissions found. Submit an existing tag with nexia submit --tag <tag>.', '제출 내역이 없습니다. nexia submit --tag <tag>로 기존 태그를 제출하세요.');
  return [plain(`${result.project.name} · ${message('Page', '페이지')} ${result.page}`),
    ...result.submissions.map(row => `${label(row)}\n  ${row.id}`),
    ...(result.has_more ? [`nexia submit list --page ${result.page + 1}`] : []),
    'nexia submit status <submission-id>',
  ].join('\n');
}

export async function selectSubmission(config, input, { appId, action = 'status' } = {}) {
  let page = 1;
  while (true) {
    const result = await recentSubmissions(config, { page, appId });
    if (!input.interactive || !result.submissions.length) return { list: result };
    const choices = result.submissions.map(row => ({ value: row.id, label: `${label(row)} · …${row.id.slice(-8)}` }));
    if (result.has_more) choices.push({ value: 'next', label: message('Older submissions →', '이전 제출 더 보기 →') });
    if (page > 1) choices.push({ value: 'previous', label: message('← Newer submissions', '← 최신 제출 보기') });
    const id = await input.choice('submission-id', plain(`${result.project.name} · ${message('Select submission', '제출 선택')} (${action})`), choices);
    if (id === 'next') page++;
    else if (id === 'previous') page--;
    else return { id, label: label(result.submissions.find(row => row.id === id)) };
  }
}

export function formatSubmission(result) {
  const { submission, review, build } = result;
  const lines = [];
  if (result.submission_reused === true) lines.push('Already submitted. Showing the existing submission; no new submission was created.');
  else if (result.submission_reused === false) lines.push('Submission received for review.');
  lines.push(`${submission.tag}: ${submission.status}`, `Submission: ${submission.id}`);
  if (submission.commit_sha) lines.push(`Commit: ${submission.commit_sha}`);
  if (submission.failure) lines.push(`Failure: ${submission.failure}`);
  if ((submission.failure === 'artifact_execution_unconfirmed' || submission.failure_detail?.code === 'artifact_execution_unconfirmed')
      && !submission.failure_detail?.diagnostic) {
    lines.push('Cause: The execution result could not be confirmed; the cause is unknown.');
  }
  const detail = submission.status === 'failed' ? submission.failure_detail : null;
  const importFailure = typeof detail?.code === 'string' && Object.hasOwn(frontendGuidance, detail.code);
  const styles = submission.check_details?.artifact_integrity?.frontend_styles;
  if (styles?.status === 'error') {
    lines.push('CSS inspection did not complete. Check the first failure before changing styles.');
  } else if (['passed', 'failed'].includes(styles?.status)) {
    const count = Number.isSafeInteger(styles.stylesheets) && styles.stylesheets >= 0 ? ` (stylesheets: ${styles.stylesheets})` : '';
    lines.push(`Frontend styles: ${styles.status}${count}`);
    for (const item of Array.isArray(styles.findings) ? styles.findings.slice(0, 16) : []) {
      if (typeof item?.code === 'string' && Object.hasOwn(styleGuidance, item.code)
          && typeof item.file === 'string' && /^frontend\/[A-Za-z0-9_./-]{1,240}\.css$/.test(item.file)) {
        lines.push(`  ${item.file} [${item.code}] ${styleGuidance[item.code]}`);
      }
    }
  }
  if (importFailure) {
    const location = submission.check_details?.app_frontend_tests;
    if (location?.code === detail.code && typeof location.file === 'string' && location.file.length <= 240
        && /^(?:package-lock\.json|frontend\/(?:nexia-host\.json|(?:(?!\.{1,2}\/)[A-Za-z0-9_.-]+\/)*[A-Za-z0-9_.-]+\.js))$/.test(location.file)) {
      const position = [location.line, location.column].every(n => Number.isSafeInteger(n) && n > 0 && n <= 8388609)
        ? `:${location.line}:${location.column}` : '';
      lines.push(`Frontend compatibility: ${location.file}${position}`);
      if (typeof location.specifier === 'string' && /^[a-zA-Z0-9_@./-]{1,160}$/.test(location.specifier)) {
        lines.push(`Module: ${location.specifier}`);
      }
      if (typeof location.expression === 'string' && /^import\(this\.[a-zA-Z_$][a-zA-Z0-9_$]{0,63}\)$/.test(location.expression)) {
        lines.push(`Import: ${location.expression}`);
      }
    }
    lines.push(frontendGuidance[detail.code]);
  }
  if (detail && typeof detail === 'object' && !Array.isArray(detail)) {
    for (const field of ['phase', 'code']) {
      if (typeof detail[field] === 'string' && ((field === 'code' && importFailure) || /^[a-z][a-z0-9_]{0,79}$/.test(detail[field]))) lines.push(`Failure ${field}: ${detail[field]}`);
    }
    if (['source', 'images', 'inventory', 'build', 'export'].includes(detail.stage)) lines.push(`Failure stage: ${detail.stage}`);
    if (typeof detail.code === 'string' && Object.hasOwn(sourceGuidance, detail.code)) lines.push(`Cause: ${sourceGuidance[detail.code]}`);
    const diagnostics = {
      process_failed: 'The build process failed.',
      process_timeout: 'The build process timed out.',
      process_unavailable: 'The build process could not be started.',
      registry_manifest_mismatch: 'The uploaded image does not match the built image.',
      registry_empty_image: 'The image has no filesystem layer and was rejected by the registry.',
      registry_access_denied: 'The platform does not have access to the image registry.',
      registry_authentication_failed: 'The platform could not authenticate to the image registry.',
      app_manifest_invalid: 'Add a valid version 2 nexia.json App manifest.',
      frontend_contract_missing: 'The frontend build must produce dist/frontend/nexia-host.json.',
      worker_lease_expired: 'The build worker stopped responding or timed out.',
      unknown: detail.code === 'artifact_execution_failed'
        ? 'The build failed; the platform did not provide a specific cause.'
        : 'The execution result could not be confirmed; the cause is unknown.',
    };
    if (typeof detail.diagnostic === 'string' && Object.hasOwn(diagnostics, detail.diagnostic)) lines.push(`Cause: ${diagnostics[detail.diagnostic]}`);
    if (Number.isInteger(detail.exit_code) && detail.exit_code >= 0 && detail.exit_code <= 255) lines.push(`Exit code: ${detail.exit_code}`);
    const actions = {
      await_reconciliation: 'Wait for the platform to confirm that the previous execution stopped.',
      retry_existing: 'Retry the existing submission when it is ready.',
      wait: 'Check this submission again later.',
      inspect_checks: 'Inspect the failed checks below.',
      reduce_source: 'Check the tagged source with nexia check. The GitHub archive also includes files outside the App snapshot.',
      check_repository_access: 'Check the repository and its access permissions.',
      contact_support: 'Contact support with this submission ID.',
    };
    if (!importFailure && typeof detail.action === 'string' && Object.hasOwn(actions, detail.action)) lines.push(`Action: ${actions[detail.action]}`);
  }
  if (submission.failure === 'test_recipe_mismatch') lines.push('App checks stopped before execution because the platform test environment versions did not match. No App code change or new tag is needed.');
  if (submission.cleanup?.status === 'failed' && submission.cleanup.reason === 'registry_error') {
    lines.push('Image cleanup: failed due to a registry error; the platform will retry. This does not change the review result.');
  } else if (submission.cleanup?.status === 'removed') {
    lines.push('Image cleanup: removed.');
  }
  if (build?.review_note) lines.push(`Review note: ${build.review_note}`);
  if (review) {
    lines.push(`Review: ${review.status}`);
    const advisory = review.dashboard_route_advisory;
    if (advisory && advisory.scope === 'inventory_only' && Array.isArray(advisory.missing)) {
      lines.push('Dashboard route inventory is partial: route order, parameter bindings and permissions are not verified.');
      for (const item of advisory.missing.slice(0, 50)) {
        if (item && ['source', 'widget'].includes(item.kind)
            && typeof item.key === 'string' && /^[a-z][a-z0-9_.-]{0,190}$/.test(item.key)
            && typeof item.path === 'string' && /^\/[A-Za-z0-9_.\/:{}-]{1,511}$/.test(item.path)) {
          lines.push(`  Warning: ${item.key} (${item.kind}) is absent from the route inventory: ${item.path}. Check the registered route.`);
        }
      }
      if (Number.isSafeInteger(advisory.omitted) && advisory.omitted > 0) lines.push(`  Additional inventory warnings omitted: ${advisory.omitted}`);
    } else if (advisory?.scope === 'unavailable') {
      lines.push('Dashboard route inventory is unavailable; routes, bindings and permissions are not verified.');
    }
    for (const check of review.checks ?? []) {
      lines.push(`  ${check.title || check.key}: ${check.status}`);
      if (['failed', 'error', 'blocked'].includes(check.status)) {
        const reason = check.details?.reason;
        const hint = reason === 'preparation' && ['app_php_tests', 'app_frontend_tests', 'platform_tests'].includes(check.key)
          && !check.details?.failure_code
          ? (Object.hasOwn(checkGuidance, check.details.stage) ? check.details.stage : 'test_setup')
          : reason === 'prerequisite_failed' ? 'not_run' : reason;
        if (typeof hint === 'string' && Object.hasOwn(checkGuidance, hint)) lines.push(`    ${checkGuidance[hint]}`);
        if (check.key === 'migration_history') {
          for (const finding of (check.details?.findings ?? []).slice(0, 100)) {
            if (finding.kind === 'seed_version' && Number.isSafeInteger(finding.version) && finding.version > 0
                && ['changed', 'removed', 'out_of_order'].includes(finding.reason)) {
              const release = typeof finding.release_version === 'string' && /^[0-9A-Za-z.+-]{1,100}$/.test(finding.release_version) ? finding.release_version : 'previous release';
              lines.push(`    Seeding version ${finding.version}: ${finding.reason} since App ${release}. Restore the published Seeder and register a corrective Seeder in a new version. Development remains available without administrator approval.`);
              for (const file of (Array.isArray(finding.files) ? finding.files : []).slice(0, 200)) {
                if (typeof file === 'string' && /^[A-Za-z0-9_./-]+\.php$/.test(file)) lines.push(`      ${file}`);
              }
              if (/^[a-f0-9]{64}$/.test(finding.published_sha256 ?? '')) lines.push(`    Published seeding hash: ${finding.published_sha256}`);
              if (/^[a-f0-9]{64}$/.test(finding.source_digest ?? '')) lines.push(`    Published source hash: ${finding.source_digest}`);
            }
            if (typeof finding.migration === 'string' && /^[A-Za-z0-9_-]{1,255}$/.test(finding.migration) && ['changed', 'removed'].includes(finding.reason)) {
              lines.push(`    ${finding.migration}.php: ${finding.reason} since publication`);
            }
          }
        }
        if (check.key === 'migration_compatibility') {
          for (const finding of (check.details?.findings ?? []).slice(0, 100)) {
            if (typeof finding.table === 'string' && /^[A-Za-z0-9_]{1,63}$/.test(finding.table)
                && typeof finding.reason === 'string' && /^[a-z_]{1,80}$/.test(finding.reason)
                && (finding.column == null || (typeof finding.column === 'string' && /^[A-Za-z0-9_]{1,63}$/.test(finding.column)))) {
              lines.push(`    ${finding.table}${finding.column ? '.' + finding.column : ''}: ${finding.reason}`);
            }
          }
        }
        for (const field of ['stage', 'reason', 'failure_code']) {
          const value = check.details?.[field];
          if (typeof value === 'string' && /^[A-Za-z0-9_.:-]{1,160}$/.test(value)) lines.push(`    ${field}: ${value}`);
        }
      }
    }
    if (review.analysis_progress) lines.push(`Analysis: ${review.analysis_progress.completed}/${review.analysis_progress.total}`);
  }
  let next;
  switch (submission.status) {
    case 'waiting':
      next = 'Source collection or an earlier submission is pending. Check status later; do not submit again.';
      break;
    case 'queued':
    case 'building':
    case 'running':
      next = 'Build is pending or running. Check status later; do not submit again.';
      break;
    case 'succeeded':
      next = 'Automatic checks passed. Await administrator review; approval and publication are separate.';
      break;
    case 'built':
      if (submission.retryable && submission.retry_kind === 'toolchain_rebuild') {
        next = submission.retry_ready === true
          ? `Run all checks again with the available platform toolchain: nexia submit retry ${submission.id}. The App version, source and previous results are preserved; no administrator approval is required to retry.`
          : 'The platform test environment is not ready for another attempt. Check this submission later; do not create a new tag or duplicate submission.';
        break;
      }
      next = review?.ready_for_human_review
        ? 'Checks passed. Await administrator review; approval and publication are separate.'
        : 'Checks are incomplete. Inspect the checks and feedback in Developers before retrying or changing code.';
      break;
    case 'approved':
      next = 'Approved. Await administrator publication; this does not confirm deployment.';
      break;
    case 'published':
      next = 'Published. Check nexia status or contact the operator for deployment availability; publication does not confirm deployment or installation.';
      break;
    case 'failed':
      if (submission.retry_blocked_reason === 'worker_reconciliation') {
        next = 'The platform is verifying whether the previous build execution has stopped. Check this submission later; do not create a new tag or duplicate submission. No administrator approval is required.';
      } else if (detail?.action === 'contact_support') {
        next = 'Share the submission ID and failure code with support. Do not include raw logs or credentials.';
      } else if (detail?.action === 'reduce_source') {
        next = 'Reduce the source size or file count, then submit a new version tag.';
      } else if (detail?.action === 'check_repository_access') {
        next = 'Check the connected repository, access permissions and pushed tag before retrying.';
      } else if (submission.retryable && submission.retry_ready !== true) {
        next = submission.retry_blocked_reason === 'artifact_toolchain_not_ready'
          ? submission.failure === 'test_recipe_mismatch'
            ? 'The platform test environment correction is pending. Check this submission again after it is applied; do not submit again.'
            : 'This submission cannot be retried in the current test environment. Check the first failed step before retrying.'
          : 'Retry is not ready. Check the submission in Developers before taking further action.';
      } else {
        next = submission.retryable
          ? `Retry the existing submission: nexia submit retry ${submission.id}${submission.failure === 'test_recipe_mismatch' ? ' (no administrator approval required)' : ''}`
          : 'Read the failed checks, correct the source, and submit a new version tag. Keep nexia dev running; no administrator permission is needed.';
      }
      break;
    case 'needs_review':
      next = 'Await administrator approval or rejection. Keep developing with nexia dev; review does not restrict editing or execution.';
      break;
    case 'rejected':
      next = 'Read the review feedback in Developers, address it, and submit a new version tag. Do not move the old tag.';
      break;
    case 'cancelled':
      next = 'This submission is cancelled. Submit a new version tag to request another review.';
      break;
    default:
      next = 'Inspect the current submission in Developers before taking further action.';
  }
  if (importFailure && !submission.retryable && !submission.retry_blocked_reason) {
    next = 'Fix the source or build configuration, rebuild and submit a new tag. Do not retry unchanged source with this inspector.';
  }
  lines.push(`Next: ${next}`, `Check: nexia submit status ${submission.id}`);
  return lines.map(plain).join('\n');
}
