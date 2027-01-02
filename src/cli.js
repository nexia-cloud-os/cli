#!/usr/bin/env node
import pkg from '../package.json' with { type: 'json' };
import { cleanupStatus } from './cleanup-status.js';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { mkdir, readFile, readdir, rm, lstat, writeFile, rename } from 'node:fs/promises';
import { setup } from './setup.js';
import { retryDevRead } from './dev-retry.js';
import { updateCli } from './update.js';
import { banner } from './banner.js';
import { refreshProjectInstructions } from './project-instructions.js';
import { readDocs, formatDocs } from './docs.js';
import { recentSubmissions, selectSubmission, formatSubmissions, formatSubmission } from './submissions.js';
import { initLaravelApp, runDevtools, installDevtools } from './devtools.js';
import { readConnection, setEndpoint, login, request, saveConnection, validateEndpoint } from './connection.js';
import { repository, submitTag, isVersionTag } from './repository.js';
import { configuredDevApps, configureDevApps } from './dev-selection.js';
import { startDevSession, listDevSessions, stopDevSessions, formatSessions } from './dev-sessions.js';
import { workspaceDev } from './workspace-dev.js';
import { testApp } from './app-tests.js';
import { checkMigrationHistory } from './migration-history.js';
import { sourceSnapshot } from './source-snapshot.js';
import { nativeDev } from './native-dev.js';
import { runDatabaseOperation, formatSeedingResult } from './database-operations.js';
import { setupLocalDatabase } from './local-database.js';
import { registerApp, restartExecution, restartProjectExecutions } from './apps.js';
import { bindWorkspace, findWorkspace, discoverApps } from './workspace.js';
import { commands, groups, parseCommand, validateOptions, helpText, InputError } from './commands.js';
import { Cancelled, createInput, language, message } from './input.js';
import { appTargets, appPlan, generatorPlan, generatorArguments, planSummary, findApp, isUuid } from './scaffold.js';
import { createDevReporter, devFailure, devTask } from './dev-output.js';
import { plain } from './terminal.js';

const exists = file => lstat(file).then(() => true, error => { if (error.code === 'ENOENT') return false; throw error; });
const log = value => console.error(value);
async function refreshAfterUpdate(input) {
  try {
    const workspace = await findWorkspace(process.cwd());
    if (workspace) await refreshProjectInstructions(workspace, { input });
  } catch (error) {
    if (error.code === 'CANCELLED') throw error;
    console.warn('Could not locate the project. Retry nexia dev from the project root.');
  }
}

const output = (options, data, text) => console.log(options.json ? JSON.stringify(data) : text);
const formatAppStatus = apps => ['APP\tGIT\tGIT TAG (LAST CHECK)\tSUBMITTED TAG\tPUBLISHED\tDEPLOYED', ...(apps ?? []).map(app => {
  const state = app.release_status;
  return [app.key, state?.git_status ?? 'unknown', state?.git_tag ?? state?.git_tag_status ?? 'unknown', state?.submitted_tag ?? '—', state?.published_version ?? '—', state?.deployed_version ?? '—'].join('\t')
    + (state?.git_tag_checked_at ? `\n  Git checked: ${state.git_tag_checked_at}` : '')
    + cleanupStatus(app.cleanup)
    + (state?.deployment_environment ? `\n  Deployment: ${state.deployment_environment} (${state.deployment_status ?? 'unknown'})` : '');
})].join('\n');

async function readBinding(directory, name) {
  const folder = path.join(directory, '.nexia'), file = path.join(folder, name);
  for (const target of [folder, file]) {
    const stat = await lstat(target).catch(error => { if (error.code === 'ENOENT') throw new InputError('Run nexia dev in the intended project to register this App first.'); throw error; });
    if (stat.isSymbolicLink() || (target === file && (!stat.isFile() || stat.size > 8192))) throw new InputError('Invalid App binding.');
  }
  try { return JSON.parse(await readFile(file, 'utf8')); }
  catch (error) { if (error instanceof SyntaxError) throw new InputError(`Invalid JSON in ${file}. Restore the project or App binding values before retrying.`); throw error; }
}
async function databaseBinding(directory) {
  const config = await readConnection();
  const [project, app] = await Promise.all(['project.json', 'app.json'].map(name => readBinding(directory, name)));
  if (!isUuid(project.project_id || '') || !isUuid(app.id || '') || validateEndpoint(project.endpoint) !== validateEndpoint(config.endpoint) || validateEndpoint(app.endpoint) !== validateEndpoint(config.endpoint)) throw new InputError('App binding is invalid.');
  const connection = await retryDevRead(() => request(config, 'connection'), { log });
  if (connection.status !== 'connected' || connection.project?.id !== project.project_id) throw new InputError('This App is linked to another project. Run nexia login from its project folder.');
  return { config, app, project, connection };
}
async function submissionContext() {
  const config = await readConnection(), connection = await request(config, 'connection');
  if (connection.status !== 'connected' || !isUuid(connection.project?.id || '')) throw new InputError('Run nexia login from the intended project first.');
  const workspace = await findWorkspace(process.cwd()), directory = await findApp();
  const binding = workspace || (directory ? await readBinding(directory, 'project.json') : null);
  if (binding && (binding.project_id !== connection.project?.id || validateEndpoint(binding.endpoint) !== validateEndpoint(config.endpoint))) {
    throw new InputError('Folder and login differ. Run nexia login from the intended project.');
  }
  const app = directory ? await readBinding(directory, 'app.json') : null;
  if (app && (!isUuid(app.id || '') || validateEndpoint(app.endpoint) !== validateEndpoint(config.endpoint))) throw new InputError('Invalid App binding. Run nexia dev from its project.');
  return { config: { ...config, project: connection.project }, appId: app?.id };
}

async function authenticate(projectId, options, workspace) {
  const config = await readConnection();
  const endpoint = workspace?.endpoint || process.env.NEXIA_ENDPOINT || config.endpoint;
  validateEndpoint(endpoint);
  if (endpoint !== config.endpoint) await setEndpoint(endpoint);
  return login(projectId, { recoveryKey: workspace?.root || process.cwd(), log, ...(options['no-browser'] ? { openBrowser: false } : {}) });
}
async function review(input, options, title, makePlan) {
  let plan = await makePlan();
  if (!input.interactive || options.yes || options['dry-run']) {
    await input.confirm(planSummary(title, plan));
    return plan;
  }
  while (true) {
    log(planSummary(title, plan));
    const action = await input.choice('review', message('Review the plan', '내용을 확인하세요'), [
      { value: 'run', label: message('Create', '생성') }, { value: 'edit', label: message('Edit an answer', '답변 수정') }, { value: 'cancel', label: message('Cancel', '취소') },
    ], 'cancel');
    if (action === 'run') return plan;
    if (action === 'cancel') throw new Cancelled();
    const fields = Object.entries(plan.values).filter(([key]) => !(key === 'sort' && plan.values.navigation === false));
    const key = await input.choice('edit-field', message('Which setting?', '수정할 항목'), fields.map(([key, value]) => ({ value: key, label: `${key}: ${value}` })));
    // Keep all answers except the edited field. Re-run the same validators and dependencies.
    const editedOptions = { ...options, chinese: Boolean(plan.values['label-zh']), ...plan.values, ...(plan.name ? { name: plan.name } : {}) };
    delete editedOptions[key];
    if (key === 'navigation') for (const dependent of ['navigation-group', 'navigation-subgroup', 'icon', 'sort']) delete editedOptions[dependent];
    input.setOptions(editedOptions);
    if (key === 'sdk') editedOptions.sdk = await input.choice('sdk', message('Laravel SDK (React SDK stays on 2)', 'Laravel SDK (React SDK는 2 유지)'), ['2', '3'], plan.values.sdk);
    plan = await makePlan(input, editedOptions);
  }
}

let input, parsed, devReporter;
try {
  parsed = parseCommand(process.argv.slice(2));
  let { name, argument, options } = parsed;
  if (options.version) console.log(pkg.version);
  else if (options.help || !name) {
    input = createInput(options);
    if (options.help || !await updateCli(input, options, { automatic: true })) console.log(helpText(name));
  }
  else if (name === 'docs' || name.startsWith('docs ')) {
    const data = await readDocs(name, argument, options.locale || language);
    output(options, data, formatDocs(data));
  }
  else {
    input = createInput(options);
    if (name === 'dev') {
      if (process.stderr.isTTY && !process.env.CI && !options.json) log(banner(process.stderr));
      devReporter = createDevReporter(log);
      devReporter.task('startup', 'running', 'Checking CLI version and project…');
    }
    if (groups[name]) {
      const child = await input.choice('command', message('Choose a task', '작업을 선택하세요'), groups[name].map(child => ({ value: child, label: commands[`${name} ${child}`].description[0] })), undefined, { hint: `nexia ${name} <${groups[name].join('|')}>` });
      name += ` ${child}`;
      validateOptions(name, options);
    }
    if (name === 'test') {
      const targets = await appTargets(options, input, { all: true });
      input.close();
      const controller = new AbortController();
      const abort = () => controller.abort();
      process.once('SIGINT', abort);
      process.once('SIGTERM', abort);
      try {
        for (const directory of targets) {
          if (controller.signal.aborted) break;
          try { await testApp(directory, options, { signal: controller.signal, log }); }
          catch (error) { process.exitCode = error.exitCode || 1; log(error.message); }
        }
        if (controller.signal.aborted) process.exitCode = 130;
      } finally {
        process.removeListener('SIGINT', abort);
        process.removeListener('SIGTERM', abort);
      }
    } else if (name === 'update') {
      const installed = await updateCli(input, options);
      if (installed) input = createInput(options); // The installer closed the previous reader.
      if (!options['dry-run']) await refreshAfterUpdate(input);
    } else if (await updateCli(input, options, { automatic: true, fresh: name === 'dev', onChecked: ({ current, latest, updateAvailable, checkFailed }) => {
      const status = checkFailed ? `${current} · update check unavailable`
        : updateAvailable ? `${current} · ${latest} available` : `${current} · up to date`;
      if (devReporter) devReporter.summary([['CLI version', status]]);
    } })) {
      if (name === 'dev') {
        input = createInput(options);
        devReporter.pause({ retain: true });
        await refreshAfterUpdate(input);
      }
      // Restart explicitly so the requested operation never runs with the old loaded modules.
    } else if (name === 'setup') {
      const generatorsOnly = await input.boolean('devtools', message('Install App generators only? Choose No to also install/upgrade PHP and Composer (macOS).', '앱 생성 도구만 설치할까요? 아니요를 선택하면 PHP·Composer도 설치/업그레이드합니다 (macOS).'), false);
      if (!generatorsOnly && process.platform !== 'darwin') throw new InputError('Automatic system installation supports macOS only. Install PHP 8.5.12+ and Composer, then run nexia setup --devtools.');
      const sdk = options.sdk ?? '2';
      await input.confirm(options['upgrade-devtools'] || options.sdk
        ? message(`Set up generators with Laravel SDK ${sdk}. Existing App files stay unchanged.`, `Laravel SDK ${sdk}로 생성기를 준비합니다. 기존 앱 파일은 유지됩니다.`)
        : generatorsOnly ? 'Install/update managed PHP App generators.' : 'Install/upgrade Homebrew PHP and Composer, then install/update managed App generators. Existing runtime versions may change.');
      input.close();
      if (!generatorsOnly) await setup({ dryRun: options['dry-run'] });
      await installDevtools({ dryRun: options['dry-run'], upgrade: options['upgrade-devtools'], sdk });
    } else if (name === 'create app') {
      let originalArgument = argument;
      const plan = await review(input, options, message('Create App', '앱 생성'), async (editor = input, edited = options) => {
        const result = await appPlan(originalArgument, edited, editor);
        originalArgument = path.basename(result.directory);
        return result;
      });
      input.close();
      await initLaravelApp(plan.directory, { ...plan.values, dryRun: options['dry-run'] });
      console.log(`${options['dry-run'] ? 'Plan' : 'Created'}: ${plan.directory}`);
      if (!options['dry-run']) console.log(`Next: cd ${JSON.stringify(plan.directory)}, install App dependencies (composer install --no-scripts, npm install), then run nexia test and nexia test --frontend. Start nexia dev for sandbox verification.`);
    } else if (name.startsWith('make ')) {
      const kind = name.split(' ')[1];
      let originalArgument = argument, selectedDirectory;
      const plan = await review(input, options, message(`Create ${kind}`, `${kind} 생성`), async (editor = input, edited = options) => {
        const result = await generatorPlan(kind, originalArgument, edited, editor, selectedDirectory);
        selectedDirectory = result.directory;
        originalArgument = result.name;
        return result;
      });
      input.close();
      const args = generatorArguments(kind, plan);
      // Keep the generator's preflight and existing-file policy before any write.
      await runDevtools([...args, '--dry-run'], plan.directory);
      if (!options['dry-run']) await runDevtools(args, plan.directory);
    } else if (name === 'create project') {
      const folder = await input.text('directory', message('New project folder', '새 프로젝트 폴더'), { value: argument, hint: 'nexia create project <directory>', required: true, validate: value => /^[a-zA-Z0-9][a-zA-Z0-9._-]*$/.test(value) });
      const directory = path.resolve(folder);
      if (await findWorkspace(path.dirname(directory)) || await findApp(path.dirname(directory))) throw new InputError('Do not create a project inside another project or App.');
      if (await exists(directory) && ((await lstat(directory)).isSymbolicLink() || (await readdir(directory)).length)) throw new InputError('Use a new or empty project folder.');
      const projectName = await input.text('name', message('Project display name', '프로젝트 표시 이름'), { defaultValue: path.basename(directory), required: true, validate: value => value.length <= 100 });
      const current = await readConnection(), endpoint = validateEndpoint(process.env.NEXIA_ENDPOINT || current.endpoint);
      await input.confirm(`Create project: ${projectName}\nFolder: ${directory}\nPlatform: ${endpoint}\nBrowser approval is required.`);
      await mkdir(directory, { recursive: true });
      if (endpoint !== current.endpoint) await setEndpoint(endpoint);
      const connected = await login(undefined, { projectName, recoveryKey: directory, log, ...(options['no-browser'] ? { openBrowser: false } : {}) });
      await bindWorkspace(directory, { endpoint: connected.endpoint, project: connected.project, input });
      if (connected.recoveryFile) await rm(connected.recoveryFile);
      console.log(`Project created: ${connected.project.name}\nNext: cd ${JSON.stringify(directory)}, then nexia create app.`);
    } else if (['connect', 'login'].includes(name)) {
      const workspace = await findWorkspace(process.cwd());
      if (name === 'connect' && (workspace && workspace.root !== process.cwd() || await findApp())) throw new InputError('Run nexia connect from the project root, outside an App.');
      const standalone = !workspace && name === 'login' ? await findApp() : null;
      const appBinding = standalone && await exists(path.join(standalone, '.nexia/project.json')) ? await readBinding(standalone, 'project.json') : null;
      const loginScope = workspace || appBinding;
      const projectId = await input.text('project-id', message('Project ID from Developers', 'Developers의 프로젝트 ID'), { value: argument ?? loginScope?.project_id, hint: `nexia ${name} <project-id>`, required: true, validate: isUuid });
      if (loginScope && projectId !== loginScope.project_id) throw new InputError('This folder belongs to another project. Use a separate project folder.');
      if (name === 'connect') await input.confirm(`Connect folder: ${process.cwd()}\nProject: ${projectId}`);
      const connected = await authenticate(projectId, options, loginScope);
      if (name === 'connect') {
        await bindWorkspace(process.cwd(), { endpoint: connected.endpoint, project: connected.project, input });
        console.log(`Project connected: ${connected.project.name}\nNext: create or clone Apps directly inside this folder, then nexia dev.`);
      } else {
        console.log(message('Signed in. Run nexia status, then nexia dev. Restart any watcher using the previous login.', '로그인했습니다. nexia status로 확인한 뒤 nexia dev를 실행하세요. 이전 인증으로 실행 중인 watcher는 재시작하세요.'));
      }
      if (connected.recoveryFile) await rm(connected.recoveryFile);
    } else if (name === 'logout') {
      await input.confirm(message(
        'Sign out of this CLI login. Local watchers are not stopped; run nexia stop first if needed. Project bindings, sandbox data and the browser login remain. Remote CLI requests will require nexia login again.',
        '현재 CLI 인증을 해제합니다. 로컬 watcher는 종료하지 않으므로 필요하면 먼저 nexia stop을 실행하세요. 프로젝트 연결·샌드박스 데이터·브라우저 로그인은 유지됩니다. 원격 CLI 요청은 nexia login으로 다시 인증해야 합니다.',
      ));
      const config = await readConnection();
      if (config.token) {
        try { await request(config, 'connection', { method: 'DELETE' }); }
        catch (error) { if (error.status !== 401) throw error; }
      }
      await saveConnection({ endpoint: config.endpoint });
      console.log(message('CLI signed out. Resume from the project folder: nexia login → nexia status → nexia dev.', 'CLI 로그아웃 완료. 프로젝트 폴더에서 nexia login → nexia status → nexia dev로 다시 시작하세요.'));
    } else if (name === 'status') {
      const workspace = await findWorkspace(process.cwd()), currentApp = await findApp(), config = await readConnection();
      let connection = null;
      if (config.token) {
        try { connection = await request(config, 'connection'); }
        catch (error) { if (error.status !== 401) throw error; }
      }
      const authenticated = connection?.status === 'connected';
      const matches_folder = workspace ? connection?.project?.id === workspace.project_id && config.endpoint === workspace.endpoint : null;
      const { apps } = authenticated && matches_folder !== false ? await request(config, 'apps') : { apps: [] };
      const data = { apps, authenticated, matches_folder, endpoint: config.endpoint, project: connection?.project || null,
        folder: workspace ? { root: workspace.root, project_id: workspace.project_id } : null, app: currentApp,
        sandbox: connection?.sandbox ? { id: connection.sandbox.id, status: connection.sandbox.status } : null };
      output(options, data, `${data.authenticated ? 'Authenticated' : 'Not authenticated — run nexia login'}\nPlatform: ${data.endpoint}\nProject: ${data.project?.name || '—'}\nFolder: ${workspace?.root || 'Not connected — run nexia connect'}\nApp: ${currentApp || '—'}\nSandbox: ${data.sandbox?.status || '—'}${data.matches_folder === false ? '\nFolder and login differ. Run nexia login from this project.' : ''}\n${formatAppStatus(data.apps)}\nLocal sessions and ports: nexia ps`);
    } else if (name === 'ps' || name === 'stop') {
      const workspace = await findWorkspace(process.cwd());
      const root = workspace?.root || await findApp();
      if (!root) throw new InputError('Run this command from the project or App folder used for nexia dev.');
      const port = options.port === undefined ? undefined : Number(options.port);
      if (port !== undefined && (!Number.isInteger(port) || port < 1 || port > 65535)) throw new InputError('--port must be an integer from 1 to 65535.');
      const sessions = name === 'stop' ? await stopDevSessions(root, port) : await listDevSessions(root);
      output(options, { root, sessions }, name === 'ps' ? formatSessions(sessions) : sessions.length
        ? sessions.map(session => `${session.port}: ${session.status}${session.root && session.root !== root ? ` (${path.basename(session.root)})` : ''}`).join('\n') + '\nOnly local development stops; sandbox data is retained.'
        : 'No tracked local development sessions found. Older CLI sessions require Ctrl+C or manual port inspection.');
      if (name === 'stop' && sessions.some(session => session.status === 'unreachable')) process.exitCode = 1;
    } else if (name === 'check') {
      const targets = await appTargets(options, input, { all: true });
      input.close();
      const baseline = options['migration-baseline'];
      if (baseline !== undefined) {
        if (targets.length !== 1) throw new InputError('Select one App with --app when using --migration-baseline.');
        await checkMigrationHistory(targets[0], baseline);
        console.log('Migration history matches the selected baseline under database/migrations.');
      }
      let failed = false;
      for (const directory of targets) {
        log(`Check: ${directory}`);
        try {
          await sourceSnapshot(directory, { transfer: true, report: log });
          await runDevtools(['validate', directory], directory);
        } catch (error) { failed = true; log(error.message); }
      }
      if (failed) throw new Error('One or more App checks failed. See the results above.');
      console.info('[NEXIA_READ_BATCH_INFO] Registered route batching is checked during runtime catalog extraction, not source checks. Undeclared reads run individually; batching advice never blocks build or submission.');
      console.log('Source checks passed. Dynamic reference querySchema/fieldSchema catalogs were not evaluated; nexia dev validates them in isolation. Runtime behavior, review and production deployment were not verified.');
    } else if (name === 'dev restart') {
      const workspace = await findWorkspace(process.cwd()), current = await findApp();
      if (workspace && !current && !options.app) {
        input.close();
        await restartProjectExecutions(workspace, { log });
      } else {
        const [directory] = await appTargets(options, input);
        input.close();
        await restartExecution(directory);
      }
    } else if (name === 'dev add') {
      const workspace = await findWorkspace(process.cwd());
      if (!workspace) throw new InputError('Run nexia dev add inside a connected project.');
      const app = argument;
      const operation = options.operation;
      if (operation !== undefined && (argument || options.retry || !isUuid(operation))) throw new InputError('Run nexia dev add --operation <operation-id>.');
      if (operation === undefined && !/^[a-z][a-z0-9-]{0,62}$/.test(app || '')) throw new InputError('Run nexia dev add <app-key>.');
      const config = await readConnection();
      const connection = await request(config, 'connection');
      const endpoint = validateEndpoint(config.endpoint);
      if (endpoint !== validateEndpoint(workspace.endpoint) || connection.project?.id !== workspace.project_id || connection.status !== 'connected') {
        throw new InputError('Log in to the project linked to this folder before adding an App.');
      }
      const sandbox = connection.sandbox;
      if (sandbox?.status !== 'active' || !isUuid(sandbox.id)) {
        throw new InputError('Run nexia dev or prepare your sandbox in Developers first.');
      }
      const inspect = async id => {
        const result = await request(config, `v2/sandbox/app-preparations/${id}`);
        const record = result?.operation;
        if (record?.id !== id || record.developer_sandbox_id !== sandbox.id || !isUuid(record.sandbox_release_id)
          || (record.stop_pending !== undefined && typeof record.stop_pending !== 'boolean')
          || !['queued', 'running', 'completed', 'failed', 'stopped'].includes(record.status)) throw new Error('Invalid sandbox App preparation status.');
        return record.stop_pending ? { ...record, status: 'stopping' } : record;
      };
      if (operation !== undefined) {
        const record = await inspect(operation);
        log(`Sandbox App preparation: ${record.status} (${operation}). ${plain(record.message || record.failure_code || '')}`.trim());
      } else {
        const launch = new URL(sandbox.launch_url);
        const workspaceUrl = new URL('/development/apps', validateEndpoint(sandbox.workspace_url));
        if (launch.origin !== endpoint || launch.username || launch.password) throw new Error('Invalid sandbox workspace address.');
        const parameters = { sandbox_id: sandbox.id, request_id: randomUUID(), retry_failed: options.retry === true };
        let firstPost = true;
        let reported, check = '', ready = false;
        const deadline = Date.now() + 30 * 60_000;
        while (Date.now() < deadline) {
          const state = await request(config, `v2/sandbox/apps/${app}`, { method: 'POST', body: { ...parameters, resume_stopped: firstPost } });
          firstPost = false;
          if (state.status === 'ready') {
            if (new URL(state.workspace_url).href !== workspaceUrl.href) throw new Error('Invalid sandbox workspace address.');
            log(`Ready: ${state.ready.join(', ')}\nOpen workspace: ${launch.href}\nApp development: ${workspaceUrl.href}`);
            ready = true;
            break;
          }
          if (state.status === 'failed') throw new InputError(`Sandbox App preparation failed for ${state.app} (${state.operation}). ${plain(state.message || state.failure || '')}`.trim());
          if (state.status !== 'pending' || !isUuid(state.operation)) throw new Error('Invalid sandbox App preparation status.');
          check = state.operation_status_available === true ? ` Check: nexia dev add --operation ${state.operation}` : '';
          if (reported !== state.operation) log(`Preparing ${state.app}…${check ? `\n${check.trimStart()}` : ''}`);
          reported = state.operation;
          if (check === '') {
            await delay(5000);
            continue;
          }
          while (Date.now() < deadline) {
            await delay(5000);
            const record = await inspect(state.operation);
            if (record.status === 'completed') break;
            if (['failed', 'stopped', 'stopping'].includes(record.status)) {
              throw new InputError(`Sandbox App preparation ${record.status} for ${state.app} (${state.operation}). ${plain(record.message || record.failure_code || '')}`.trim());
            }
          }
        }
        if (!ready) throw new Error(`Sandbox App preparation is still running.${check}`);
      }
    } else if (name === 'dev config') {
      const workspace = await findWorkspace(process.cwd());
      if (!workspace) throw new InputError('Run nexia dev config inside a connected project.');
      const { apps, errors } = await discoverApps(workspace.root);
      for (const error of errors) log(`${error.directory}: ${error.message}`);
      await configureDevApps(workspace, apps, options.app, input);
    } else if (name === 'dev') {
      const workspace = await findWorkspace(process.cwd());
      if (options.app && !workspace) throw new InputError('--app requires a connected project.');
      const port = options.port === undefined ? 4310 : Number(options.port);
      if (!Number.isInteger(port) || port < 1 || port > 65535) throw new InputError('--port must be an integer from 1 to 65535.');
      const directory = workspace ? workspace.root : await findApp();
      if (!directory) throw new InputError('Run nexia connect from your project folder, then nexia dev.');
      let selectedApps;
      if (workspace) {
        devReporter.task('startup', 'running', 'Discovering project Apps…');
        const { apps, errors } = await discoverApps(workspace.root);
        devReporter.task('startup', 'success', `Found ${apps.length} App${apps.length === 1 ? '' : 's'}`);
        devReporter.pause({ retain: true });
        await refreshProjectInstructions(workspace, { input });
        selectedApps = await configuredDevApps(workspace, apps, options.app, input);
        const selectedNames = selectedApps ? apps.filter(app => selectedApps.includes(app.key)).map(app => app.name) : apps.map(app => app.name);
        devReporter.summary([
          ['Project folder', workspace.root],
          ['Apps', selectedNames.join(', ') || 'Waiting for Apps'],
          ['Mode', selectedApps ? 'Selected Apps' : 'All Apps (dynamic)'],
          [message('Local address', '로컬 주소'), port ? `http://127.0.0.1:${port}` : 'Assigned automatically'],
          ['Stop', 'Ctrl+C stops local development; sandbox data is retained'],
        ]);
        devReporter.resume();
        for (const error of errors) devReporter.failure(path.basename(error.directory), error, { verbose: options.verbose === true });
      } else {
        devReporter.task('startup', 'success', 'App project found');
        devReporter.summary([
          ['App folder', directory],
          [message('Local address', '로컬 주소'), port ? `http://127.0.0.1:${port}` : 'Assigned automatically'],
          ['Frontend', 'Preparing build/watch'],
          ['Database', 'Migrations are manual: nexia db migrate'],
          ['Stop', 'Ctrl+C stops local development; sandbox data is retained'],
        ]);
      }
      input.close();
      const shutdown = new AbortController(), stop = () => shutdown.abort();
      process.once('SIGINT', stop); process.once('SIGTERM', stop);
      let session;
      try {
        session = await startDevSession(directory, { port, projectId: workspace?.project_id, stop });
        const devOptions = { verbose: options.verbose === true, signal: shutdown.signal, port, container: options.container === true, app: selectedApps, reporter: devReporter, log, onStatus: value => session.update(value) };
        await (workspace ? workspaceDev(workspace, devOptions) : nativeDev(directory, devOptions));
      } finally { await session?.close(); process.removeListener('SIGINT', stop); process.removeListener('SIGTERM', stop); }
    } else if (name === 'db local') {
      const directory = await findApp();
      if (!directory) throw new InputError('Run nexia db local from the selected App folder.');
      if (!await exists(path.join(directory, '.nexia', 'app.json'))) await registerApp(directory, { log });
      const binding = await databaseBinding(directory);
      await input.confirm(`Prepare local PostgreSQL ${process.env.PGDATABASE || '(set PGDATABASE)'} for ${binding.app.key}. This prepares two App roles, Core reference keys and the basic sandbox directory snapshot. Existing App data is retained.`);
      input.close();
      const local = await setupLocalDatabase(binding.config, binding.app.id);
      const file = path.join(directory, '.nexia', 'local-database.json');
      const existing = await lstat(file).catch(error => { if (error.code === 'ENOENT') return null; throw error; });
      if (existing && (!existing.isFile() || existing.isSymbolicLink())) throw new Error('Invalid local database connection file.');
      const temporary = `${file}.${randomUUID()}.tmp`;
      await writeFile(temporary, JSON.stringify({ endpoint: binding.config.endpoint, project_id: binding.project.project_id,
        app_id: binding.app.id, binding_id: local.id, database: local.database_name,
        host: process.env.PGHOST || '127.0.0.1', port: Number(process.env.PGPORT || 5432) }) + '\n', { mode: 0o600, flag: 'wx' });
      await rename(temporary, file);
      console.log(`Local App database ready: ${local.database_name} (${local.id}). Keep nexia dev running to serve the sandbox runtime.`);
    } else if (name === 'db access') {
      const workspace = await findWorkspace(process.cwd()), directory = await findApp();
      const project = workspace || (directory ? await readBinding(directory, 'project.json') : null);
      if (!project || !isUuid(project.project_id || '')) throw new InputError('Run nexia db access from the connected project or one of its App folders.');
      const config = await readConnection();
      const session = await request(config, 'connection');
      if (session.status !== 'connected' || session.project?.id !== project.project_id
          || validateEndpoint(project.endpoint) !== validateEndpoint(config.endpoint)) throw new InputError('Folder and login differ. Run nexia login from the intended project.');
      const route = 'v2/database-access';
      let state;
      try { state = await request(config, route); }
      catch (error) {
        if (error.status === 404) throw new Error('Update Core to support one database connection per personal sandbox.');
        throw error;
      }
      if (!isUuid(state.sandbox_id || '')) throw new Error('Platform returned an invalid sandbox database scope.');
      const sandboxId = state.sandbox_id;
      if (options.revoke) {
        await input.confirm(`Close external SQL access to your sandbox in ${session.project.name}. App data is retained.`);
        input.close();
        state = await request(config, route, { method: 'DELETE' });
        console.log(`Database access: ${state.status}. This sandbox SQL account's existing sessions are being closed.`);
      } else {
        if (options.ip || ['off', 'revoked', 'failed', 'needs_review'].includes(state.status)) {
          const address = await input.text('ip', 'SQL client public IPv4 address', {
            value: options.ip || state.observed_ip, required: true,
            validate: value => /^(?:\d{1,3}\.){3}\d{1,3}$/.test(value),
          });
          await input.confirm(`Allow one SQL account to read and write all App data in your personal sandbox for ${session.project.name} from ${address}. Core data and schema changes are excluded.`);
          log(message('Registering sandbox database access…', '샌드박스 DB 접속 권한을 등록하고 있습니다…'));
          state = await request(config, route, { method: 'POST', body: { addresses: [address] } });
        }
        input.close();
        const started = Date.now();
        for (let attempt = 0; attempt < 36 && !['ready', 'failed', 'needs_review', 'expired', 'revoked'].includes(state.status); attempt++) {
          log(message(`Database access: ${state.status} — ${Math.floor((Date.now() - started) / 1000)}s elapsed; waiting for server and gateway (up to 3 minutes).`,
            `DB 접속 준비: ${state.status} — ${Math.floor((Date.now() - started) / 1000)}초 경과 · 서버와 게이트웨이 적용 대기 중 (최대 3분)`));
          await delay(5000);
          const current = await readConnection();
          if (current.endpoint !== config.endpoint || current.token !== config.token) throw new Error('Login changed while waiting. Rerun nexia db access from the intended project.');
          state = await request(config, route);
          if (state.sandbox_id !== sandboxId) throw new Error('The personal sandbox changed. Rerun nexia db access.');
        }
        if (state.status !== 'ready') throw new Error(`Database access is ${state.status === 'needs_review' ? 'failed' : state.status}.${['failed', 'needs_review'].includes(state.status) ? ' Rerun nexia db access to retry.' : ' The request is retained; rerun nexia db access to check progress.'}`);
        const connection = await request(config, `${route}/reveal`, { method: 'POST' });
        if (!connection?.password || connection.sandbox_id !== sandboxId) throw new Error('Sandbox access changed while revealing credentials. Rerun nexia db access.');
        console.log(`Project: ${session.project.name}\nSandbox: ${sandboxId}\nHost: ${connection.host}\nPort: ${connection.port}\nDatabase: ${connection.database}\nUser: ${connection.username}\nSSL mode: ${connection.ssl_mode}\nExpires with sandbox: ${state.expires_at}\nPassword: ${connection.password}\nApp schemas:\n${(state.schemas ?? []).map(row => `  ${row.app}: ${row.schema}`).join('\n') || '  No managed App schemas yet; new App schemas are granted automatically.'}\nUse one DBeaver connection for all these Apps. Run schema migrations with nexia db migrate.`);
      }
    } else if (name.startsWith('db ')) {
      const action = name.split(' ')[1], directories = await appTargets(options, input, { all: true });
      if (options['request-id'] && (!isUuid(options['request-id']) || directories.length !== 1)) {
        throw new InputError('--request-id requires a UUID and exactly one App. Select that App with --app.');
      }
      log(`Database ${action} targets:\n${directories.map(directory => `  ${directory}`).join('\n')}`);
      const plan = [];
      for (const directory of directories) {
        try {
          const binding = await databaseBinding(directory);
          let fixture;
          if (action === 'seed' && argument) {
            fixture = await input.text('key', 'Declared fixture key', { value: argument, hint: 'nexia db seed <key>', required: true, validate: value => value.length <= 160 });
          }
          plan.push({ directory, binding, fixture, requestId: options['request-id'] || randomUUID() });
        } catch (error) {
          if (error instanceof Cancelled) throw error;
          plan.push({ directory, error });
        }
      }
      const executable = plan.filter(item => !item.error);
      if (action !== 'status' && executable.length) {
        await input.confirm(`Database operation: ${action}${['fresh', 'reset', 'refresh', 'rollback'].includes(action) ? ' — selected App data may be deleted' : ''}\n${executable.map(item => `App: ${item.binding.app.key}${item.fixture ? ` (${item.fixture})` : ''}\nRequest: ${item.requestId}`).join('\n')}`);
      }
      input.close();
      const results = [];
      for (const item of plan) {
        const app = item.binding?.app.key || path.basename(item.directory);
        try {
          if (item.error) throw item.error;
          const result = await runDatabaseOperation(item.directory, item.binding, { command: action === 'reset' ? 'rollback_all' : action === 'seed' && !item.fixture ? 'seeder' : action, options: Object.fromEntries(['step', 'batch', 'pretend', 'seed', 'class'].filter(key => options[key] !== undefined).map(key => [key, ['step', 'batch'].includes(key) && typeof options[key] === 'string' ? Number(options[key]) : options[key]])), fixture: item.fixture, requestId: item.requestId, log: value => log(`[${app}] ${value}`) });
          results.push({ app, directory: item.directory, status: 'success', ...result });
        } catch (error) {
          if (error instanceof Cancelled) throw error;
          results.push({ app, directory: item.directory, status: 'failed', ...(item.requestId ? { request_id: item.requestId } : {}),
            ...(error.database_result ? { database_result: error.database_result } : {}),
            error: { code: error.code || (error.status ? 'PLATFORM_ERROR' : 'OPERATION_FAILED'), message: error.message } });
        }
      }
      const failed = results.filter(result => result.status === 'failed').length;
      const summary = results.map(result => result.database_result?.seed_versions ? `${result.app}:\n${formatSeedingResult(result.database_result)}` : result.database_result?.statements?.length ? `${result.app}:\n${result.database_result.statements.join('\n')}` : result.database_result?.migrations ? `${result.app}:${result.database_result.inventory_complete === false ? '\nApp migration declarations could not be loaded. Showing database history and conventional migration files; custom pending paths may be incomplete.' : ''}\nStatus  Batch Migration\n${result.database_result.migrations.map(row => `${row.status === 'ran' ? 'Ran' : 'Pending'}  ${row.batch ?? '-'}  ${row.name}${row.diagnostic ? ` (${row.diagnostic})` : ''}`).join('\n')}` : result.error ? `${result.app}: failed — ${result.error.message}`
        : `${result.app}: ${result.operation ? `${result.operation.database_command}: ${result.operation.status} (${result.operation.id})` : 'No App database operation has been requested.'}`).join('\n');
      output(options, { ...(results.length === 1 ? results[0] : {}), command: action, results, failed },
        `${summary}${action === 'status' ? results.filter(row => row.last_operation).map(row => `\n${row.app}: last command ${row.last_operation.database_command} — ${row.last_operation.status}${row.last_operation.database_result?.error ? ` (${row.last_operation.database_result.error.kind})` : ''}`).join('') : ''}\n${results.length - failed} succeeded, ${failed} failed.`);
      if (failed) process.exitCode = 1;
    } else if (name === 'submit') {
      const [directory] = await appTargets(options, input);
      const tag = await input.text('tag', message('Existing Git version tag (e.g. v1.0.0)', '기존 Git 버전 태그 (예: v1.0.0)'), { required: true, validate: isVersionTag });
      const requestId = options['request-id'] || randomUUID();
      if (!isUuid(requestId)) throw new InputError('--request-id must be a UUID.');
      await input.confirm(`Submit App: ${directory}\nTag: ${tag}\nRequest: ${requestId}\nReview submission only. No Git commit, tag, push or production installation.`);
      const connected = await repository(directory, 'status', { log });
      if (connected.repository?.status !== 'connected') {
        if (!input.interactive) throw new InputError(`Connect the repository in Developers first: ${connected.console_url}`);
        await repository(directory, 'connect', { log, ...(options['no-browser'] ? { openBrowser: async () => false } : {}) });
      }
      const result = await submitTag(directory, tag, requestId, { log });
      output(options, { ...result, request_id: requestId }, `Check: nexia submit status ${result.submission.id}`);
    } else if (name.startsWith('submit ')) {
      const action = name.split(' ')[1];
      if (!argument && !['list', 'status'].includes(action) && !input.interactive) throw new InputError(`Use nexia submit list, then nexia submit ${action} <submission-id>. No change was made.`);
      if (argument && !isUuid(argument)) throw new InputError('Use a submission ID from nexia submit list, or omit it to choose.');
      const { config, appId } = await submissionContext();
      if (action === 'list') {
        const result = await recentSubmissions(config, { page: options.page === undefined ? 1 : Number(options.page), appId });
        output(options, result, formatSubmissions(result));
      } else {
        const selected = argument ? { id: argument } : await selectSubmission(config, input, { appId, action });
        if (selected.list) {
          output(options, selected.list, formatSubmissions(selected.list));
          if (action !== 'status') throw new InputError(`Use nexia submit ${action} <submission-id>; no change was made.`);
        } else {
          if (action !== 'status') await input.confirm(`${action}: ${selected.label || selected.id}\nSubmission: ${selected.id}`);
          const result = await request(config, `v2/submissions/${selected.id}${action === 'status' ? '' : `/${action}`}`, action === 'status' ? undefined : { method: 'POST', body: {} });
          if (result.submission?.id !== selected.id) throw new Error('Platform returned a different submission.');
          output(options, result, formatSubmission(result));
        }
      }
    }
  }
} catch (error) {
  const code = error.code || (error.status ? 'PLATFORM_ERROR' : 'OPERATION_FAILED');
  if (parsed?.options.json || process.argv.includes('--json')) console.log(JSON.stringify({ error: { code, message: error.message } }));
  else if (parsed?.name === 'dev') {
    if (devReporter) devReporter.failure('nexia dev', new Error(`[${code}] ${error.message}`), {
      verbose: parsed.options.verbose === true,
      next: 'https://developers.nexia.to/docs/troubleshooting-common-installation-errors',
    });
    else {
      const lines = devFailure(error, { verbose: parsed.options.verbose === true }).split('\n');
      console.error(devTask('nexia dev', 'error', `[${code}] ${lines.shift()}`));
      for (const line of lines) console.error(`│ ${line}`);
      console.error('└ Troubleshooting: https://developers.nexia.to/docs/troubleshooting-common-installation-errors');
    }
  } else console.error(`Nexia [${code}]: ${error.message}\nTroubleshooting: https://developers.nexia.to/docs/troubleshooting-common-installation-errors`);
  process.exitCode = error.exitCode || 1;
} finally { devReporter?.close(); input?.close(); }
