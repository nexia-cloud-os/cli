import { validSdkRanges } from './sdk-ranges.js';
import { pipeBuildLogs } from './dev-log.js';
import semver from 'semver';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawn } from 'node:child_process';
import { resolvePublicFile } from './project.js';
import { readFile, stat } from 'node:fs/promises';

async function modified(file) {
  try { return (await stat(file)).mtimeMs; }
  catch (error) { if (error.code === 'ENOENT') return 0; throw error; }
}

// Generated Apps use Vite's own incremental build; no App package script is run.
export async function startFrontendBuild(directory, { signal, verbose = false, log = console.log, onInvalidate = () => {}, onState = () => {} } = {}) {
  if (!(await modified(path.join(directory, 'vite.config.mjs')))) return null;
  const vite = path.join(directory, 'node_modules', 'vite', 'dist', 'node', 'index.js');
  if (!(await modified(vite))) throw new Error('Frontend dependencies are missing. Run npm install in this App, while nexia dev keeps watching.');
  const worker = fileURLToPath(new URL('./frontend-build-worker.js', import.meta.url));
  const child = spawn(process.execPath, [worker, vite, directory, verbose ? 'verbose' : 'warnings'], { cwd: directory, stdio: ['ignore', 'pipe', 'pipe', 'ipc'] });
  for (const [stream, level] of [[child.stdout, 'info'], [child.stderr, 'warning']]) {
    pipeBuildLogs(stream, log, level, { verbose });
  }
  let failure, ready = false, failed = false, generation = 0, snapshot;
  child.on('message', message => {
    if (message?.phase === 'building') { ready = false; failed = false; onInvalidate(); onState('building'); }
    if (message?.phase === 'failed') { ready = false; failed = true; onInvalidate(); onState('failed', message.detail); }
    if (message?.phase === 'ready') { ready = true; failed = false; generation++; snapshot = message.snapshot; onState('ready'); }
  });
  child.once('error', error => { failure = error; });
  child.once('exit', code => { failure = new Error(`Frontend build watcher stopped (${code}). The development watcher will restart it automatically.`); });
  const close = async () => {
    if (child.exitCode !== null || child.signalCode !== null) return;
    await new Promise(resolve => {
      child.once('close', resolve);
      child.kill('SIGTERM');
    });
  };
  if (signal?.aborted) { await close(); return null; }
  return { close, ready: () => ready, failed: () => failed, generation: () => generation, snapshot: () => snapshot, check: () => { if (failure) throw failure; } };
}

function frontendError(code, message) {
  return Object.assign(new Error(`[${code}] ${message}`), { code });
}

// Check the exact generation selected for the browser against the source approved for HMR.
export async function checkFrontendBuild(directory, generation, snapshot, appKey, host) {
  const source = name => snapshot.files.find(file => file.path === name);
  const pkg = source('package.json');
  const json = file => {
    try { return JSON.parse(Buffer.from(file.content, 'base64').toString('utf8')); }
    catch { throw frontendError('SDK_VERSION_MISMATCH', 'Check package.json and package-lock.json before building.'); }
  };
  const manifest = json(pkg);
  const ranges = [manifest?.peerDependencies, manifest?.dependencies, manifest?.devDependencies]
    .map(group => group?.['@nexia/sdk']).filter(range => range !== undefined);
  const [required] = ranges;
  if (typeof required !== 'string' || !required.trim()) throw frontendError('SDK_VERSION_MISMATCH', 'Declare @nexia/sdk in package.json and regenerate package-lock.json.');
  const lock = source('package-lock.json');
  const locked = json(lock)?.packages?.['node_modules/@nexia/sdk']?.version;
  const root = generation ? path.join('dist/frontend-generations', generation) : 'dist/frontend';
  let contract;
  try {
    const file = await resolvePublicFile(directory, path.join(root, 'nexia-host.json'));
    if ((await stat(file)).size > 16384) throw new Error();
    contract = JSON.parse(await readFile(file, 'utf8'));
    await resolvePublicFile(directory, path.join(root, 'index.js'));
    const imports = contract?.compatibility?.imports;
    if (contract?.version !== 1 || contract.app_key !== appKey || contract.compatibility?.schema_version !== 1
      || contract.compatibility.host_contract !== 1 || !imports || typeof imports !== 'object' || Array.isArray(imports)
      || Object.keys(imports).length > 8 || Object.values(imports).some(names => !Array.isArray(names) || names.length > 2048
        || new Set(names).size !== names.length || names.some(name => typeof name !== 'string' || !/^[A-Za-z_$][A-Za-z0-9_$]*$/.test(name)))
      || !Array.isArray(contract.styles) || contract.styles.length > 64) throw new Error();
    for (const style of contract.styles) {
      if (typeof style !== 'string' || !/^(?:[A-Za-z0-9_-]+\/)*[A-Za-z0-9_.-]+\.css$/.test(style)) throw new Error();
      await resolvePublicFile(directory, path.join(root, style));
    }
  } catch {
    throw frontendError('FRONTEND_MANIFEST_INVALID', 'Check the App key, index.js, named imports, nexia-host.json and CSS files. Rebuild with the SDK Vite plugin.');
  }
  const sdk = contract.compatibility.sdk;
  if (typeof locked !== 'string' || locked.length > 128 || !/^v?\d+\.\d+\.\d+$/.test(locked) || !semver.valid(locked) || semver.major(locked) < 2
      || ranges.some(range => typeof range !== 'string' || !range.trim() || range.length > 256 || !semver.satisfies(locked, range))
      || sdk?.package !== '@nexia/sdk' || sdk.required !== required || sdk.built_with !== locked) {
    throw frontendError('SDK_VERSION_MISMATCH', 'Align @nexia/sdk in package.json and package-lock.json, run npm ci and rebuild. Restart nexia dev after changing dependencies.');
  }
  if (host !== undefined) {
    if (host?.sdk_ranges !== undefined) {
      const policy = host.sdk_ranges;
      if (!validSdkRanges(host)) {
        throw frontendError('SDK_HOST_UNAVAILABLE', 'Invalid browser SDK ranges. Check the host deployment with platform support.');
      }
      if (!policy.some(([min, max]) => semver.gte(locked, min) && semver.lte(locked, max))) {
        throw frontendError('SDK_VERSION_MISMATCH', `App React SDK ${locked} is outside browser host ${host.sdk_version} support (${policy.map(pair => pair.join('-')).join(', ')}). Update the App or check the host rollout.`);
      }
      if (host.exports !== undefined) {
        if (!host.exports || typeof host.exports !== 'object' || Array.isArray(host.exports)
            || !Object.hasOwn(host.exports, '@nexia/sdk') || Object.keys(host.exports).length > 8
            || Object.values(host.exports).some(names => !Array.isArray(names) || names.some(name => typeof name !== 'string'))) {
          throw frontendError('SDK_HOST_UNAVAILABLE', 'Invalid browser module inventory. Check the host deployment with platform support.');
        }
        for (const [peer, names] of Object.entries(contract.compatibility.imports)) {
          const label = /^[a-zA-Z0-9_@./-]{1,100}$/.test(peer) ? peer : 'unknown';
          if (!Object.hasOwn(host.exports, peer)) {
            throw frontendError('SDK_BINDING_MISSING', `Browser SDK ${host.sdk_version} does not provide module ${label}. Check the shared import in the App.`);
          }
          const available = new Set(host.exports[peer]);
          const missing = names.filter(name => !available.has(name));
          if (missing.length) {
            throw frontendError('SDK_BINDING_MISSING', `Browser SDK ${host.sdk_version} lacks exports from ${label}: ${missing.join(', ').slice(0, 240)}. Check the App imports and host rollout.`);
          }
        }
      }
      return;
    }
    const valid = version => typeof version === 'string' && /^2\.\d+\.\d+$/.test(version) && semver.valid(version);
    if (!valid(host?.sdk_version) || !Array.isArray(host.sdk_compatible_versions) || host.sdk_compatible_versions.length > 64
        || !host.sdk_compatible_versions.every(valid)) {
      throw frontendError('SDK_HOST_UNAVAILABLE', 'The platform cannot confirm the browser SDK. Check the host deployment with platform support.');
    }
    if (semver.gt(locked, host.sdk_version) || ![host.sdk_version, ...host.sdk_compatible_versions].includes(semver.valid(locked))) {
      throw frontendError('SDK_VERSION_MISMATCH', `App React SDK ${locked} is not verified for browser host ${host.sdk_version}. Check the SDK release and host rollout before rebuilding.`);
    }
  }
}
