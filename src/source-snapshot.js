import path from 'node:path';
import { deflateSync } from 'node:zlib';
import { constants } from 'node:fs';
import { lstat, readdir, open, realpath, readFile } from 'node:fs/promises';
import { createHash } from 'node:crypto';

const MiB = 1024 * 1024;
const maxFiles = 2000, maxFile = 2 * MiB, maxBytes = 24 * MiB, maxTransfer = 16 * MiB;
const roots = new Set(['src', 'database', 'resources', 'routes', 'config', 'tests', 'public']);
const files = new Set(['composer.json', 'composer.lock', 'package.json', 'package-lock.json', 'pnpm-lock.yaml', 'vite.config.ts', 'vite.config.js', 'vite.config.mjs', 'vitest.config.js', 'vitest.config.mjs', 'vitest.config.cjs', 'vitest.config.ts', 'vitest.config.mts', 'vitest.config.cts', 'tsconfig.json', 'phpunit.xml', 'nexia.json']);
const extensions = new Set(['.php', '.json', '.ts', '.tsx', '.js', '.jsx', '.css', '.scss', '.html', '.svg', '.png', '.jpg', '.jpeg', '.webp', '.woff', '.woff2', '.yaml', '.yml', '.xml']);
const sha256 = value => createHash('sha256').update(value).digest('hex');

export function isSourceChange(file) {
  if (!file) return true;
  const parts = String(file).replaceAll('\\', '/').split('/');
  return (roots.has(parts[0]) || (parts.length === 1 && files.has(parts[0])))
    && !parts.some(part => part.startsWith('.') || part === 'node_modules' || part === 'vendor');
}

// Only browser source in the standard frontend roots can reuse a prepared
// Backend. Shared translations, views, public files, manifests, dependencies,
// tests and unknown extensions remain part of the runtime fingerprint.
export function runtimeSourceDigest(source) {
  const browserSource = file => /^(?:resources\/js\/.*\.(?:[cm]?js|jsx|ts|tsx|css|scss)|resources\/(?:css|scss)\/.*\.(?:css|scss))$/.test(file.path);
  return sha256('runtime-source-v1\n' + source.files.filter(file => !browserSource(file))
    .map(file => `${file.path}\0${file.sha256}\n`).join(''));
}

// Git worktrees use a gitdir file; no Git hooks or project commands are executed.
export async function sourceIsChanging(directory) {
  let git = path.join(directory, '.git');
  const info = await lstat(git).catch(error => { if (error.code !== 'ENOENT') throw error; });
  if (!info) return false;
  if (info.isSymbolicLink()) throw new Error('Git metadata must not be a symbolic link.');
  if (info.isFile()) {
    if (info.size > 4096) throw new Error('Invalid Git worktree metadata.');
    const pointer = (await readFile(git, 'utf8')).trim();
    if (!pointer.startsWith('gitdir: ')) throw new Error('Invalid Git worktree metadata.');
    git = path.resolve(directory, pointer.slice(8));
  }
  for (const marker of ['index.lock', 'HEAD.lock', 'MERGE_HEAD', 'CHERRY_PICK_HEAD', 'REVERT_HEAD', 'rebase-apply', 'rebase-merge']) {
    if (await lstat(path.join(git, marker)).then(() => true, error => { if (error.code !== 'ENOENT') throw error; return false; })) return true;
  }
  return false;
}

async function requireStableGit(directory) {
  if (await sourceIsChanging(directory)) {
    const error = new Error('Waiting for Git to finish cloning, merging or rebasing this App.');
    error.code = 'SOURCE_BUSY';
    throw error;
  }
}

/** Explicit development snapshot; no scripts, credentials, dependencies or symlinks. */
async function scanSource(directory, includeContent) {
  const root = path.resolve(directory);
  await requireStableGit(root);
  const directoryStat = await lstat(root);
  if (!directoryStat.isDirectory() || directoryStat.isSymbolicLink()) throw new Error('App source must be a real directory.');
  const rootPath = await realpath(root);
  const result = [];
  let total = 0;
  async function visit(relative) {
    if (relative.length > 240 || !/^[A-Za-z0-9_][A-Za-z0-9_./-]*$/.test(relative) || relative.split('/').some(part => part.startsWith('.'))) throw new Error(`Unsupported source path: ${relative}`);
    const file = path.join(root, relative);
    if (relative.split('/').includes('auth.json') || (relative.startsWith('public/') && path.extname(relative) === '.php')) throw new Error(`Private server code or credentials cannot use this source path: ${relative}`);
    const stat = await lstat(file);
    if (stat.isSymbolicLink()) throw new Error(`Source symlinks are not supported: ${relative}`);
    if (stat.isDirectory()) {
      for (const name of (await readdir(file)).sort()) {
        if (name.startsWith('.') || ['vendor', 'node_modules'].includes(name)) continue;
        await visit(`${relative}/${name}`);
      }
      return;
    }
    if (!stat.isFile() || (!files.has(relative) && !extensions.has(path.extname(relative)))) throw new Error(`Unsupported source file: ${relative}`);
    if (stat.size > maxFile) throw new Error(`Source file ${relative} exceeds 2 MiB by ${stat.size - maxFile} bytes.`);
    const excess = total + stat.size - maxBytes;
    if (excess > 0) throw new Error(`Source snapshot exceeds 24 MiB total by at least ${excess} byte${excess === 1 ? '' : 's'} at ${relative}.`);
    if (result.length >= maxFiles) throw new Error(`Source snapshot exceeds 2000 files at ${relative}.`);
    const handle = await open(file, constants.O_RDONLY | constants.O_NOFOLLOW);
    let bytes;
    try {
      const opened = await handle.stat();
      if (!opened.isFile() || opened.ino !== stat.ino || opened.dev !== stat.dev) throw new Error('Source changed while reading. Save and retry.');
      const buffer = Buffer.alloc(stat.size + 1);
      let offset = 0;
      while (offset < buffer.length) {
        const { bytesRead } = await handle.read(buffer, offset, buffer.length - offset, null);
        if (!bytesRead) break;
        offset += bytesRead;
      }
      bytes = buffer.subarray(0, offset);
      if (bytes.length !== stat.size || !(await realpath(file)).startsWith(`${rootPath}${path.sep}`)) throw new Error('Source changed while reading. Save and retry.');
    } finally { await handle.close(); }
    if (['composer.json', 'nexia.json', 'package.json', 'package-lock.json', 'composer.lock'].includes(relative)) {
      try { JSON.parse(bytes.toString('utf8')); }
      catch { throw new Error(`Invalid JSON in ${relative}. Fix the JSON syntax and save the file; development source watching continues.`); }
    }
    total += bytes.length;
    const fileInfo = { path: relative, sha256: sha256(bytes) };
    if (includeContent) fileInfo.content = bytes.toString('base64');
    result.push(fileInfo);
  }
  for (const name of (await readdir(root)).sort()) if (roots.has(name) || files.has(name)) await visit(name);
  if (!result.some(file => file.path === 'composer.json')) throw new Error('Native source requires composer.json.');
  await requireStableGit(root);
  result.sort((a, b) => a.path < b.path ? -1 : a.path > b.path ? 1 : 0);
  const finalRoot = await lstat(root);
  if (finalRoot.ino !== directoryStat.ino || finalRoot.dev !== directoryStat.dev || await realpath(root) !== rootPath) {
    throw new Error('Source changed while reading. Save and retry.');
  }
  return { total, files: result, digest: sha256(result.map(file => `${file.path}\0${file.sha256}\n`).join('')) };
}

export async function sourceFingerprint(directory) {
  const { files, digest } = await scanSource(directory, false);
  return { files, digest };
}

export async function sourceSnapshot(directory, { transfer = false, report } = {}) {
  const { total, files: result, digest } = await scanSource(directory, true);
  const compact = transfer && total > maxTransfer;
  // Estimate the compact budget before the format switch so healthy text-heavy Apps do not get a false warning.
  const measurePacked = compact || (report && total >= 0.8 * maxTransfer);
  let transferred = 0;
  const sizes = [];
  if (compact || report) {
    for (const file of result) {
      const size = Buffer.byteLength(file.content, 'base64');
      if (report) sizes.push({ path: file.path, size });
      let payload = size;
      if (measurePacked && !['composer.json', 'package.json', 'nexia.json'].includes(file.path)) {
        const compressed = deflateSync(Buffer.from(file.content, 'base64'), { level: 1 });
        payload = Math.min(size, compressed.length);
        if (compact && compressed.length < size) {
          file.content = compressed.toString('base64');
          file.encoding = 'zlib';
        }
      }
      transferred += payload;
    }
  }
  if (report) report(sourceBudget(sizes, total, transferred));
  if (compact && transferred > maxTransfer) {
    const excess = transferred - maxTransfer;
    throw new Error(`Packed source exceeds 16 MiB by ${excess} byte${excess === 1 ? '' : 's'}. Check large assets and generated files.`);
  }
  return { schema_version: compact ? 2 : 1, digest, files: result };
}

function sourceBudget(files, total, transferred) {
  const groups = { application: 0, tests: 0, translations: 0 };
  for (const { path, size } of files) {
    const test = path.startsWith('tests/') || path.includes('/__tests__/') || /\.(test|spec)\.[jt]sx?$/.test(path);
    groups[test ? 'tests' : path.startsWith('resources/lang/') ? 'translations' : 'application'] += size;
  }
  const largest = files.sort((a, b) => b.size - a.size).slice(0, 3);
  const usage = Math.max(total / maxBytes, files.length / maxFiles, largest[0].size / maxFile,
    transferred / maxTransfer);
  const level = usage > 1 ? 'OVER LIMIT' : usage >= 0.9 ? 'WARNING' : usage >= 0.8 ? 'NOTICE' : 'OK';
  const mib = bytes => (bytes / MiB).toFixed(2);
  const budget = `${mib(transferred)}/16 MiB (${Math.abs(maxTransfer - transferred)} bytes ${transferred > maxTransfer ? 'over' : 'free'})`;
  return [
    `[${level}] Source: ${mib(total)}/24 MiB (${maxBytes - total} original bytes free), ${files.length}/2000 files. Largest file: ${mib(largest[0].size)}/2 MiB.`,
    `Application ${mib(groups.application)} MiB, tests ${mib(groups.tests)} MiB, translations ${mib(groups.translations)} MiB.`,
    total > maxTransfer ? `Packed: ${budget}. Requires compact snapshot support.`
      : `Standard snapshot: ${maxTransfer - total} bytes before automatic compression.`
        + (total >= 0.8 * maxTransfer ? ` Estimated packed size: ${budget}.` : ''),
    'Largest files: ' + largest.map(file => `${file.path} (${file.size} bytes)`).join(', '),
  ].join('\n');
}
