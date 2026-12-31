import path from 'node:path';
import os from 'node:os';
import { spawn } from 'node:child_process';
import { mkdir, readFile, realpath, writeFile, lstat, mkdtemp, rename, rm } from 'node:fs/promises';
import semver from 'semver';
import { onPath } from './setup.js';

const toolDirectory = () => path.resolve(process.env.NEXIA_CONFIG_HOME || path.join(os.homedir(), '.config', 'nexia'), 'tools', 'devtools');
const devtoolsPackage = 'nexia-cloud-os/devtools';
const laravelPackage = 'nexia-cloud-os/sdk-laravel';
const previousPackages = ['nexia/devtools', 'nexia/app-devtools'];

async function checkToolVersions(file, { sdk, appSdk } = {}) {
  let resolved;
  try {
    resolved = JSON.parse(await readFile(file, 'utf8'));
  } catch (cause) {
    throw new Error('Cannot verify PHP generator versions. Rerun nexia setup --devtools.', { cause });
  }
  const version = name => Array.isArray(resolved?.packages) && resolved.packages.find(pkg => pkg?.name === name)?.version;
  const php = version(laravelPackage);
  const generators = version(devtoolsPackage);
  if (!semver.satisfies(generators, '2.x')) throw new Error(`Expected ${devtoolsPackage} 2.x. Check the pinned constraints and rerun nexia setup --devtools --upgrade-devtools.`);
  const expected = sdk ? `${sdk}.x` : '2.x || 3.x';
  if (!semver.satisfies(php, expected)) throw new Error(`Expected ${laravelPackage} ${expected}. Check the pinned Laravel SDK and rerun nexia setup --devtools.`);
  if ((appSdk === '3' || semver.major(php) === 3) && !semver.satisfies(generators, '^2.1')) {
    throw new Error('Laravel SDK 3 requires Devtools ^2.1. Run nexia setup --devtools --upgrade-devtools --sdk 3.');
  }
}

export async function installDevtools({ dryRun = false, upgrade = false, sdk = '2', log = console.log } = {}) {
  const directory = toolDirectory();
  log(`Install the PHP generators in ${directory}. Existing Apps and global Composer configuration are not changed.`);
  const manifestPath = path.join(directory, 'composer.json');
  const lockPath = path.join(directory, 'composer.lock');
  const readOptional = file => readFile(file, 'utf8').catch(error => {
    if (error.code === 'ENOENT') return null;
    throw error;
  });
  const previous = await readOptional(manifestPath);
  const manifest = previous === null ? { config: { 'allow-plugins': false } } : JSON.parse(previous);
  manifest.require ??= {};
  const previousVersion = previousPackages.map(name => manifest.require[name]).find(version => version !== undefined);
  const selectedVersion = manifest.require[devtoolsPackage] ?? previousVersion;
  const devtoolsVersion = '^2.1';
  const sdkVersion = `^${sdk}.0`;
  const managed = !selectedVersion || upgrade || selectedVersion === manifest.extra?.['nexia-managed-devtools']
    || ['*', '^0.1', '^0.2'].includes(selectedVersion);
  // Composer resolves complex constraints. Reject obvious legacy pins before touching vendor.
  const legacyPin = value => /^[~^=]?v?[01](?:\.\d+){0,2}$/.test(value);
  if (!managed && legacyPin(selectedVersion)) {
    throw new Error(`Preserving generator constraint ${selectedVersion}. To replace it, run nexia setup --devtools --upgrade-devtools --sdk ${sdk}.`);
  }
  // Only manage a Laravel constraint added by this CLI, never a user pin.
  const sdkPin = manifest.require[laravelPackage];
  const ownSdk = !sdkPin || manifest.extra?.['nexia-managed-sdk'] === sdkPin;
  if (ownSdk) {
    manifest.require[laravelPackage] = sdkVersion;
    manifest.extra = { ...manifest.extra, 'nexia-managed-sdk': sdkVersion };
  } else if (legacyPin(sdkPin)) {
    throw new Error(`Review the pinned Laravel SDK in the managed tools directory before selecting SDK ${sdk}.`);
  }
  log(`Laravel SDK ${manifest.require[laravelPackage]} (${ownSdk ? 'managed' : 'pinned'}).`);
  manifest.require[devtoolsPackage] = managed ? devtoolsVersion : selectedVersion;
  if (managed) manifest.extra = { ...manifest.extra, 'nexia-managed-devtools': devtoolsVersion };
  else if (manifest.extra) delete manifest.extra['nexia-managed-devtools'];
  log(managed ? `Managed generators ${devtoolsVersion} (${upgrade ? 'explicit upgrade' : 'CLI default'}).`
    : `Preserving generator constraint ${selectedVersion}. Use nexia setup --devtools --upgrade-devtools to select ${devtoolsVersion}.`);
  for (const name of previousPackages) delete manifest.require[name];
  const previousLock = await readOptional(lockPath);
  const lock = previousLock === null ? null : JSON.parse(previousLock);
  const previousLocked = previousPackages.filter(name => lock?.packages?.some(pkg => pkg.name === name));
  if (dryRun) return;
  const composer = await onPath('composer');
  if (!composer || !await onPath('php')) throw new Error('Install PHP 8.5.12+ and Composer first, then run nexia setup --devtools.');
  await mkdir(directory, { recursive: true, mode: 0o700 });
  const operation = lock
    ? ['update', devtoolsPackage, laravelPackage, ...previousLocked, '--with-all-dependencies', '--minimal-changes']
    : ['update'];
  // Composer can rewrite its lock before failing. Keep both original files until the binary is ready.
  const staging = await mkdtemp(path.join(directory, '.install-'));
  const stagedManifest = path.join(staging, 'composer.json');
  const stagedLock = path.join(staging, 'composer.lock');
  const env = { ...process.env, COMPOSER: stagedManifest, COMPOSER_HOME: path.join(directory, 'composer-home') };
  delete env.COMPOSER_VENDOR_DIR;
  delete env.COMPOSER_BIN_DIR;
  try {
    await writeFile(stagedManifest, JSON.stringify(manifest, null, 2) + '\n', { mode: 0o600 });
    if (previousLock !== null) await writeFile(stagedLock, previousLock, { mode: 0o600 });
    const runComposer = args => new Promise((resolve, reject) => {
      const child = spawn(composer, [...args, '--no-interaction', '--no-scripts', '--no-plugins', '--prefer-dist'], { cwd: directory, env, shell: false, stdio: 'inherit' });
      child.once('error', reject);
      child.once('close', code => code === 0 ? resolve() : reject(new Error('PHP generator installation failed. Resolve the Composer error above and rerun nexia setup --devtools.')));
    });
    await runComposer([...operation, '--no-install']);
    await checkToolVersions(stagedLock, { sdk });
    const checkSettings = async () => {
      if (await readOptional(manifestPath) !== previous || await readOptional(lockPath) !== previousLock) {
        throw new Error('Generator settings changed during setup. Review them and rerun nexia setup --devtools.');
      }
    };
    await checkSettings();
    await runComposer(['install']);
    await realpath(path.join(directory, 'vendor/bin/nexia-app'));
    await checkToolVersions(path.join(directory, 'vendor/composer/installed.json'), { sdk });
    await checkSettings();
    await rename(stagedLock, lockPath);
    await rename(stagedManifest, manifestPath);
  } finally { await rm(staging, { recursive: true, force: true }); }
  log('PHP generators are ready. Use nexia create app, nexia make resource and nexia make page.');
}

export async function runDevtools(args, directory) {
  const managed = await realpath(path.join(toolDirectory(), 'vendor/bin/nexia-app')).catch(error => {
    if (error.code === 'ENOENT') return null;
    throw error;
  });
  const executable = process.env.NEXIA_DEVTOOLS_PATH
    ? await realpath(process.env.NEXIA_DEVTOOLS_PATH) : managed || await onPath('nexia-app');
  if (!executable) throw new Error('Run nexia setup --devtools to install the PHP generators, then retry this command.');
  const root = await realpath(directory).catch(error => {
    if (error.code === 'ENOENT') return path.resolve(directory);
    throw error;
  });
  const relative = path.relative(root, executable);
  if (relative === '' || (!relative.startsWith(`..${path.sep}`) && relative !== '..' && !path.isAbsolute(relative))) {
    throw new Error('Use an independently installed nexia-app executable, not a script inside the App directory.');
  }
  if (executable === managed) {
    const sdkIndex = args.indexOf('--sdk');
    await checkToolVersions(path.join(toolDirectory(), 'vendor/composer/installed.json'), { appSdk: sdkIndex < 0 ? undefined : args[sdkIndex + 1] });
  }
  await new Promise((resolve, reject) => {
    const child = spawn('php', [executable, ...args, '--no-interaction'], { shell: false, stdio: 'inherit' });
    child.once('error', error => reject(new Error(`Cannot start PHP App generators: ${error.message}`)));
    child.once('close', code => code === 0 ? resolve() : reject(new Error(`App generator failed (exit ${code}). Review its output; existing files were not reset.`)));
  });
}

export async function initLaravelApp(directory, options, { generate = runDevtools } = {}) {
  if ((!options.vendor || !options.family) && !process.stdin.isTTY) throw new Error('Laravel Apps require --vendor <vendor> and --family <family-key>.');
  directory = path.resolve(directory);
  if (!options.dryRun && await lstat(directory).then(() => true, error => { if (error.code === 'ENOENT') return false; throw error; })) {
    throw new Error('Choose a new App directory. Existing files were not changed.');
  }
  const args = ['make:app', options.name || path.basename(directory), '--directory', directory];
  for (const key of ['vendor', 'family', 'key', 'table-prefix', 'display-name', 'sdk']) {
    if (options[key] !== undefined) args.push(`--${key}`, options[key]);
  }
  for (const key of options.prerequisite || []) args.push('--prerequisite', key);
  if (options.dryRun) args.push('--dry-run');
  if (options.dryRun) { await generate(args, directory); return directory; }
  const staging = await mkdtemp(path.join(path.dirname(directory), '.nexia-init-'));
  const generated = path.join(staging, 'app');
  args[3] = generated;
  try {
    await generate(args, generated);
    // Cancellation may exit successfully. Publish only a complete scaffold.
    for (const file of ['nexia.json', 'composer.json', 'package.json', 'resources/js/index.ts']) {
      const stat = await lstat(path.join(generated, file));
      if (!stat.isFile() || stat.isSymbolicLink()) throw new Error('App generation did not complete.');
    }
    if (options.sdk !== undefined) {
      const php = JSON.parse(await readFile(path.join(generated, 'composer.json'), 'utf8'));
      const js = JSON.parse(await readFile(path.join(generated, 'package.json'), 'utf8'));
      const react = [js.peerDependencies?.['@nexia/sdk'], js.devDependencies?.['@nexia/sdk']];
      if (php.require?.[laravelPackage] !== `^${options.sdk}.0` || react.some(range => range !== '^2.0')) throw new Error('Generated SDK requirements do not match --sdk. Check the selected Devtools version.');
    }
    if (await lstat(directory).then(() => true, error => { if (error.code === 'ENOENT') return false; throw error; })) throw new Error('App destination appeared during generation; it was preserved.');
    await rename(generated, directory);
    return directory;
  } finally { await rm(staging, { recursive: true, force: true }); }
}
