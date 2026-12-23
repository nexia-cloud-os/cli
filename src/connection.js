import { preparationFailureDetails, preparationLocation, preparationNextAction } from './preparation-failure.js';
import { access, mkdir, readFile, writeFile, chmod, rename, rm } from 'node:fs/promises';
import { execFile } from 'node:child_process';
import { gzip } from 'node:zlib';
import { promisify } from 'node:util';
import { randomBytes, createHash } from 'node:crypto';
import os from 'node:os';
import path from 'node:path';

export const configDirectory = () => process.env.NEXIA_CONFIG_HOME || path.join(os.homedir(), '.config', 'nexia');
const configFile = () => path.join(configDirectory(), 'connection.json');
const defaultEndpoint = 'https://developers.nexia.to';
const uuid = value => typeof value === 'string' && /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(value);

export function sourceWaitDetails(update) {
  const since = Date.parse(update.started_at || update.created_at);
  const overdue = Number.isFinite(since) && Date.now() - since >= 120_000;
  return `Source update ${update.id} (${update.status}). ${overdue
    ? 'Still waiting; contact platform support with this ID. Source and data are retained.'
    : 'Waiting for the existing update; source and data are retained.'}`;
}

export function validateEndpoint(value) {
  const url = new URL(value);
  const local = ['localhost', '127.0.0.1', '[::1]', 'host.docker.internal'].includes(url.hostname) || url.hostname.endsWith('.localhost') || url.hostname.endsWith('.test');
  if (url.username || url.password || url.pathname !== '/' || url.search || url.hash || !(url.protocol === 'https:' || (local && url.protocol === 'http:'))) {
    throw new Error('Use an HTTPS origin. HTTP is allowed only for an explicit local endpoint.');
  }
  return url.origin;
}

export async function readConnection() {
  try { return JSON.parse(await readFile(configFile(), 'utf8')); }
  catch (error) { if (error.code === 'ENOENT') return { endpoint: defaultEndpoint }; throw error; }
}

export async function saveConnection(config) {
  await mkdir(configDirectory(), { recursive: true, mode: 0o700 });
  await chmod(configDirectory(), 0o700);
  const temporary = `${configFile()}.${randomBytes(8).toString('hex')}`;
  await writeFile(temporary, JSON.stringify(config) + '\n', { mode: 0o600, flag: 'wx' });
  await rename(temporary, configFile());
}

export async function setEndpoint(endpoint) {
  endpoint = validateEndpoint(endpoint);
  await saveConnection({ endpoint });
  return endpoint;
}

export async function request(config, route, { method = 'GET', body, compress = false, authenticated = true, signal: externalSignal } = {}) {
  if (authenticated && !config.token) throw new Error('Connect a project first: nexia login <project-id>');
  const endpoint = validateEndpoint(config.endpoint);
  // Immutable source snapshots can carry 24 MiB of JSON over local container
  // forwarding. This upload deadline does not extend runtime authority leases.
  const timeout = method === 'POST' && route === 'v2/sources' ? 120_000 : 30_000;
  const signal = externalSignal ? AbortSignal.any([externalSignal, AbortSignal.timeout(timeout)]) : AbortSignal.timeout(timeout);
  let response, payload;
  try {
    const json = body ? JSON.stringify(body) : undefined;
    const zipped = compress && route === 'v2/sources' && method === 'POST' && json?.length >= 65536
      ? await promisify(gzip)(json, { level: 1 }) : null;
    response = await fetch(`${endpoint}/developer-api/${route}`, {
      method, headers: { Accept: 'application/json', ...(body ? { 'Content-Type': zipped ? 'application/gzip' : 'application/json' } : {}), ...(authenticated ? { Authorization: `Bearer ${config.token}` } : {}) },
      body: zipped ?? json, redirect: 'error', signal,
    });
    if (response.status === 204) return null;
    payload = await response.json().catch(error => {
      if (error instanceof SyntaxError) return {};
      throw error;
    });
  } catch (error) {
    if (signal.aborted) error = signal.reason;
    error.platformRequest = `${method} /developer-api/${route}`;
    throw error;
  }
  if (!response.ok) {
    const error = new Error(`Platform HTTP ${response.status}: ${Object.values(payload.errors || {}).flat().join(' ') || payload.message || response.statusText}`);
    if (response.status === 409 && payload.status === 'preparation_pending') {
      const update = payload.blocking_source_update;
      if (uuid(update?.id) && uuid(update.operation_id) && ['queued', 'running'].includes(update.status)) {
        error.blockingSourceUpdate = update;
        error.message += `\n${sourceWaitDetails(update)}`;
      }
      const op = payload.blocking_operation;
      const location = preparationLocation(op, config.endpoint);
      if (location && ['queued', 'running', 'failed', 'needs_review'].includes(op.status)) {
        error.blockingOperation = op;
        error.message += `\nBlocking preparation: ${op.id} (${op.status}).\n${preparationFailureDetails(op.failure, op.recovery_check)}${location}`;
        error.message += op.status === 'needs_review'
          ? preparationNextAction(op)
          : 'Wait for this preparation to finish; do not submit duplicate requests.';
      }
    }
    error.status = response.status;
    error.platformRequest = `${method} /developer-api/${route}`;
    error.platformStatus = payload.status;
    if (response.status === 409 && method === 'POST' && route === 'apps'
      && typeof payload.sandbox_app_key === 'string' && /^[a-z][a-z0-9-]{0,62}$/.test(payload.sandbox_app_key)) {
      error.sandboxAppKey = payload.sandbox_app_key;
    }
    if (response.status === 429) {
      const retryAfter = response.headers.get('retry-after');
      const wait = /^\d+$/.test(retryAfter ?? '') ? Number(retryAfter) * 1000 : Date.parse(retryAfter ?? '') - Date.now();
      error.retryAfterMs = Number.isFinite(wait) ? Math.max(1000, Math.min(wait, 86_400_000)) : 60_000;
    }
    throw error;
  }
  return payload;
}

export async function openLoginBrowser(url) {
  if (!process.stdin.isTTY || process.env.SSH_CONNECTION || process.env.SSH_TTY
      || await access('/.dockerenv').then(() => true, () => false)
      || await access('/run/.containerenv').then(() => true, () => false)) return false;
  const launcher = process.platform === 'darwin' ? ['open', [url]]
    : process.platform === 'win32' ? ['rundll32.exe', ['url.dll,FileProtocolHandler', url]]
      : ['xdg-open', [url]];
  try {
    await promisify(execFile)(launcher[0], launcher[1], { timeout: 5000, maxBuffer: 1024 });
    return true;
  } catch { return false; }
}

export async function login(projectId, { log = console.log, pollMs = 2000, openBrowser = openLoginBrowser, projectName, recoveryKey } = {}) {
  if (projectName !== undefined && (typeof projectName !== 'string' || !projectName.trim() || projectName.length > 100)) throw new Error('Project name must contain 1 to 100 characters.');
  if (projectName === undefined && !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(projectId || '')) throw new Error('Use nexia login <project-id> from your project page.');
  if (projectName !== undefined) projectName = projectName.trim();
  const current = await readConnection();
  const recoveryFile = recoveryKey ? path.join(configDirectory(), `pairing-${createHash('sha256').update(`${current.endpoint}:${recoveryKey}`).digest('hex')}.json`) : null;
  let pairing;
  if (recoveryFile) {
    try {
      const saved = JSON.parse(await readFile(recoveryFile, 'utf8'));
      if (saved.project_name !== projectName || saved.project_id !== projectId) throw new Error('An earlier project approval is pending for this folder. Resume with the same project name or ID.');
      pairing = saved.pairing;
    } catch (error) { if (error.code !== 'ENOENT') throw error; }
  }
  if (!pairing) {
    const deadline = Date.now() + 600_000;
    for (let attempt = 0; ; attempt++) {
      try {
        pairing = await request(current, 'pair', { method: 'POST', body: projectName === undefined ? { project_id: projectId } : { project_name: projectName }, authenticated: false });
        break;
      } catch (error) {
        if (error.status !== 429 || attempt >= 2 || Date.now() + error.retryAfterMs >= deadline) throw error;
        log(`Approval requests are rate limited. Retrying in ${Math.ceil(error.retryAfterMs / 1000)} seconds…`);
        await new Promise(resolve => setTimeout(resolve, error.retryAfterMs));
      }
    }
    if (recoveryFile) {
      await mkdir(configDirectory(), { recursive: true, mode: 0o700 });
      await writeFile(recoveryFile, JSON.stringify({ project_name: projectName, project_id: projectId, pairing }), { mode: 0o600, flag: 'wx' });
    }
  }
  const verification = new URL(pairing.verification_url);
  if (verification.origin !== new URL(current.endpoint).origin || !/^[a-f0-9]{64}$/.test(pairing.token)) throw new Error('Invalid pairing response.');
  log(`Open ${verification.href}\nEnter code: ${pairing.user_code}\nApprove only the project you intended. Waiting for browser approval (10 minutes)…`);
  if (openBrowser) await openBrowser(verification.href).catch(() => false);
  const pending = { endpoint: current.endpoint, token: pairing.token };
  const deadline = Date.now() + Math.min(pairing.expires_in, 600) * 1000;
  while (Date.now() < deadline) {
    let result;
    try { result = await request(pending, 'connection'); }
    catch (error) {
      if (error.status === 429 && Date.now() + error.retryAfterMs < deadline) {
        log(`Approval checks are rate limited. Retrying the same approval in ${Math.ceil(error.retryAfterMs / 1000)} seconds…`);
        await new Promise(resolve => setTimeout(resolve, error.retryAfterMs));
        continue;
      }
      // Only an explicitly expired, unapproved pairing is safe to replace.
      // Revoked or inaccessible approved projects must never create a duplicate.
      if (recoveryFile && error.status === 410 && error.platformStatus === 'pairing_expired') {
        await rm(recoveryFile);
        log('Unapproved pairing expired. Run the same command to request a new approval.');
      }
      throw error;
    }
    if (result.status === 'connected') {
      if (!/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(result.project?.id ?? '')) throw new Error('Platform returned an invalid project.');
      if ((projectName === undefined && result.project.id !== projectId) || (projectName !== undefined && result.project.name !== projectName)) throw new Error('The approved project does not match.');
      await saveConnection({ ...pending, project: result.project });
      log(`Connected: ${result.project.name}\nCLI credentials are stored privately and are never copied into the app.`);
      return { ...pending, project: result.project, recoveryFile };
    }
    await new Promise(resolve => setTimeout(resolve, pollMs));
  }
  throw new Error('Browser approval wait ended. Run the same command to resume approval.');
}
