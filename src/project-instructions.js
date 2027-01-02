import { createHash, randomUUID } from 'node:crypto';
import { lstat, mkdir, readFile, rename, unlink, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { projectAppCandidates } from './project.js';
import { paint, plain } from './terminal.js';

const maxBytes = 1024 * 1024;
const lf = text => text.replaceAll('\r\n', '\n');
const digest = value => createHash('sha256').update(value).digest('hex');

async function inspect(file) {
  try { return await lstat(file); }
  catch (error) { if (error.code !== 'ENOENT') throw error; }
}

async function directory(folder) {
  if (!(await lstat(folder)).isDirectory()) throw new Error('Use a real directory: ' + folder);
}

// Reject unsafe files and non-round-trippable text before staging any writes.
async function snapshot(file) {
  const stat = await inspect(file);
  if (!stat) return null;
  if (!stat.isFile() || stat.nlink !== 1 || stat.size > maxBytes) return undefined;
  const bytes = await readFile(file);
  const text = bytes.toString('utf8');
  return Buffer.from(text).equals(bytes) ? text : undefined;
}

async function replace(file, before, after) {
  if (await snapshot(file) !== before) throw new Error('Concurrent AGENTS.md edit: ' + file);
  const temp = file + '.' + randomUUID();
  try {
    const mode = before === null ? 0o600 : (await lstat(file)).mode & 0o777;
    await writeFile(temp, after, { flag: 'wx', mode });
    if (await snapshot(file) !== before) throw new Error('Concurrent AGENTS.md edit: ' + file);
    await rename(temp, file);
  } finally {
    await unlink(temp).catch(error => { if (error.code !== 'ENOENT') throw error; });
  }
}

const managed = body => `<!-- nexia-managed sha256=${digest(body)} -->\n${body}`;

// Released project templates before managed headers. Match the entire template
// after restoring only the original binding substitutions.
const legacy = new Set([
  '31e3193cfb3b10c3c2482e28ca7852309981af808a251e5b37d6ce990601febc', // 0bef0b1
  '189f89667b06cb86ef57a1f745dab9e3bd203f300d999d6e7a217df4da424e0c', // 6994a93
  'f47211f89203ff1b2d6fff724859f56b5a107dd111a8bd2b75e17d496bf7b219', // 78d2440
  'ac863b3e4156600173cabfd700953bef16ce72557f279aeff7d08c3bb9cb4902', // e404651
  'a3244a7652f9a89f4236dd8a82381e873433d673ad7762b5dc9cf60aa12f1277', // a3f99c5
  'cfb9fd89836da2063be8ee0a4577e4cd59b03585f1110ca30e6efd96fc6fa032', // e7671c1
  '345b2a29afe6c61c3de5a8c01f5fe3aeb72bfd99037421d51fc70c7bb56bcc17', // 89ce2f1
  'fabc7254bc6874aa69456ebc9a29674cfaa57e66bade8d3b9c77c2a142158342', // b24a20b
  '1740033a39cd08ef78a8b2224e9e82b62e991403b87042b4d69ffff0dabd06e7', // 24ad4c3
  'fa52c226a730e2f8a7f6a71cb9dd2a500336713ddebce450641b5a2a5a6ba205', // a0daf28
  '483cf70afc5ef601d55a142371eeee93aced3fc8c4d7f9f607119cf8112212b1', // 9df9de7
  '4bc71983b8fc10cf00e10ccccdc707eced3a74be015f15c6c1bf01f5bd47a790', // d37a745
  '7b22f35d7e6d907ef0c7f289a9a18f81d84afafb10a2bcf084315a291078a8a6', // 8fc612e
  '57e1206ad7cb4070a1767d6d04da1552115b6a837a330bbc19b5faf6648a350b', // 40a13d8
  '30f004c3376fabc22600629c6983700c687fdb1260162a3a89e435dd89b778c2', // cf735f9
]);

// A developer may have appended notes after the generated template.
// The footer only locates a candidate. Require an exact released hash.
function originalLength(text, workspace, name) {
  const footer = /https:\/\/github\.com\/nexia-cloud-os\/developer-support\/issues\.(?:\r?\n|$)/.exec(text);
  if (!name || !footer) return 0;
  const length = footer.index + footer[0].length;
  const normalized = lf(text.slice(0, length)).replace(/\n?$/, '\n')
    .replace('- Project name: ' + name, '- Project name: {{ projectName }}')
    .replace('- Platform: ' + workspace.endpoint, '- Platform: {{ endpoint }}')
    .replaceAll(workspace.project_id, '{{ projectId }}');
  return legacy.has(digest(normalized)) ? length : 0;
}

const start = '<!-- NEXIA:START -->';
const end = '<!-- NEXIA:END -->';

// Only rewrite a single intact managed region. Preserve all surrounding bytes.
function projectUpdate(before, instructions, workspace, projectName) {
  const offset = before.indexOf(start);
  if (before.lastIndexOf(start) !== offset) return null;
  const close = before.indexOf(end);
  let body = before;
  const eol = before.match(/\r?\n/)?.[0] ?? '\n';
  let prefix = '', suffix = eol;
  if (offset >= 0 || close >= 0) {
    if (offset < 0 || close < offset || close !== before.lastIndexOf(end)) return null;
    prefix = before.slice(0, offset);
    suffix = before.slice(close + end.length);
    const region = lf(before.slice(offset + start.length, close));
    const header = region.match(/^\n<!-- nexia-managed sha256=([a-f0-9]{64}) -->\n/);
    if (!header) return null;
    body = region.slice(header[0].length);
    if (header[1] !== digest(body)) return null;
  }
  // Compare generated content with canonical line endings. Never normalize local notes.
  const name = body.match(/^- Project name: (".*")$/m)?.[1];
  const values = { projectName: projectName == null ? name ?? '""' : JSON.stringify(projectName),
    projectId: workspace.project_id, endpoint: workspace.endpoint };
  const template = values.projectName === '""' ? instructions.replace('- Project name: {{ projectName }}\n', '') : instructions;
  const rendered = template.replace(/{{ (projectName|projectId|endpoint) }}/g, (_, key) => values[key]);
  const formatted = text => text.replaceAll('\n', eol);
  if (offset < 0 && before) {
    const copy = formatted(rendered);
    const length = before.startsWith(copy) ? copy.length
      : before === copy.replace(/\r?\n$/, '') ? before.length
      : originalLength(before, workspace, name);
    if (length) suffix = eol + before.slice(length);
    else prefix = before + (before.endsWith('\n') ? eol : eol + eol);
  }
  return prefix + formatted(start + '\n' + managed(rendered) + end) + suffix;
}

async function showAppFiles(root) {
  const files = [];
  for (const { name } of await projectAppCandidates(root)) {
    const folder = path.join(root, name);
    if (!(await inspect(path.join(folder, 'nexia.json')))?.isFile()) continue;
    const candidates = ['AGENTS.md', 'CLAUDE.md'];
    if ((await inspect(path.join(folder, 'docs')))?.isDirectory()) {
      candidates.push('docs/README.md', 'docs/DOMAIN-MODEL.md', 'docs/PAGES.md');
    }
    for (const file of candidates) {
      if ((await inspect(path.join(folder, file)))?.isFile()) files.push(plain(path.join(name, file)));
    }
  }
  if (!files.length) return;
  console.warn('Existing App instructions and design notes (unchanged):');
  for (const file of files.sort()) console.warn('  ' + file);
  console.warn('These files may be developer-authored. Back them up separately before editing.');
  console.warn('Keep App-specific rules and custom UI. Remove only material you have reviewed and no longer need.');
}

async function confirmMigration(root, input) {
  console.warn(paint('WARNING — BACK UP YOUR PROJECT AGENTS.md BEFORE CONTINUING', 'error', process.stderr));
  console.warn('Project: ' + plain(root));
  console.warn('Save personal notes outside the project first. The CLI replaces original templates or appends a managed section to custom files.');
  console.warn('Edited templates may leave duplicate rules. Compare them before relying on the new section.');
  console.warn('App AGENTS.md, CLAUDE.md and docs/ stay unchanged. Future updates refresh only the intact Nexia section.');
  console.warn('Korean backup instructions: nexia docs read getting-started-cli --locale ko');
  if (input?.interactive) {
    try { await showAppFiles(root); }
    catch { console.warn('Could not list all App instructions and design notes. Review App folders separately.'); }
    const answer = await input.choice('project-instructions', 'Have you saved your personal notes?', [
      { value: 'later', label: 'Update later' },
      { value: 'ready', label: 'Backup complete or no personal notes — update project AGENTS.md' },
    ], 'later');
    if (answer === 'ready') return true;
  }
  console.warn('Project AGENTS.md unchanged. Retry nexia dev in a terminal after backing up.');
  return false;
}

export async function refreshProjectInstructions(workspace, { projectName, input, firstBinding = false } = {}) {
  const { root } = workspace;
  const file = path.join(root, 'AGENTS.md');
  try {
    await directory(root);
    if (await inspect(path.join(root, 'nexia.json'))) return;
    const before = await snapshot(file);
    // Read at refresh time so an npm update uses the installed template.
    const template = lf(await readFile(new URL('./templates/project-agents.md', import.meta.url), 'utf8'));
    const after = before === undefined ? null : projectUpdate(before ?? '', template, workspace, projectName);
    if (after === null) {
      console.warn('Project AGENTS.md unchanged. Check for links, invalid text or edits inside the Nexia section.');
      return;
    }
    if (after === before) return;
    if (Buffer.byteLength(after) > maxBytes) {
      console.warn('Project AGENTS.md unchanged. The updated file would exceed 1 MiB.');
      return;
    }
    if (!before?.includes(start) && !(firstBinding && before === null)) {
      if (!await confirmMigration(root, input)) return;
      if (before !== null) {
        const local = path.join(root, '.nexia');
        await directory(local);
        const folder = path.join(local, 'backup-' + randomUUID());
        await mkdir(folder, { mode: 0o700 });
        await writeFile(path.join(folder, '.gitignore'), '*\n', { flag: 'wx', mode: 0o600 });
        await writeFile(path.join(folder, 'AGENTS.md'), before, { flag: 'wx', mode: 0o600 });
        console.warn('Original AGENTS.md saved in .nexia/' + path.basename(folder));
      }
    }
    await replace(file, before, after);
  } catch (error) {
    if (error.code === 'CANCELLED') throw error;
    console.warn('Could not update project AGENTS.md. Retry nexia dev. ' + error.message);
  }
}
