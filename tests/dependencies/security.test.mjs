import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test from 'node:test';

const require = createRequire(import.meta.url);
const manifest = require('../../package.json');
const lock = require('../../package-lock.json');
const root = dirname(require.resolve('../../package.json'));
const expoRequire = createRequire(require.resolve('expo/package.json'));
const cliRequire = createRequire(expoRequire.resolve('@expo/cli/package.json'));
const tar = cliRequire('tar');
const semver = cliRequire('semver');
const archiveUtility = cliRequire.resolve('./build/src/utils/tar.js');

test('lockfile matches the manifest and preserves the supported application stack', () => {
  assert.deepEqual(lock.packages[''].dependencies, manifest.dependencies);
  assert.deepEqual(lock.packages[''].devDependencies, manifest.devDependencies);
  assert.deepEqual(lock.packages[''].engines, manifest.engines);
  assert.equal(manifest.engines.node, '>=22.18.0');
  assert.match(manifest.scripts.test, /tests\/billing\/\*\.test\.mjs/);
  assert.match(manifest.scripts.test, /tests\/dependencies\/\*\.test\.mjs/);
  for (const [name, version] of Object.entries({
    react: '19.1.0',
    'react-dom': '19.1.0',
    'react-native': '0.81.5',
    'react-native-purchases': '10.9.0',
    '@supabase/supabase-js': '2.58.0',
    expo: '54.0.38',
    'expo-router': '6.0.24',
  })) {
    assert.equal(lock.packages[`node_modules/${name}`].version, version, name);
  }
  for (const [path, entry] of Object.entries(lock.packages)) {
    if (path.endsWith('/expo')) assert.match(entry.version, /^54\./, path);
    if (path.endsWith('/@expo/cli')) assert.match(entry.version, /^54\./, path);
  }
});

test('every installed copy of the targeted dependencies meets the tested security patch floors', () => {
  const floors = {
    'cross-spawn': { 7: '7.1.2' },
    'shell-quote': { 1: '1.12.0' },
    ws: { 6: '6.2.8', 7: '7.5.15', 8: '8.23.2' },
    nanoid: { 3: '3.3.20' },
    postcss: { 8: '8.5.35' },
    '@babel/core': { 7: '7.29.19' },
    '@humanfs/node': { 0: '0.16.8' },
    '@isaacs/brace-expansion': { 5: '5.0.1' },
    '@xmldom/xmldom': { 0: '0.8.15' },
    ajv: { 6: '6.15.0', 8: '8.20.0' },
    'baseline-browser-mapping': { 2: '2.11.44' },
    browserslist: { 4: '4.29.6' },
    'brace-expansion': { 1: '1.1.22', 2: '2.1.8' },
    compression: { 1: '1.8.2' },
    'fast-uri': { 3: '3.1.9' },
    flatted: { 3: '3.6.1' },
    'js-yaml': { 3: '3.15.3', 4: '4.3.3' },
    minimatch: { 3: '3.1.5' },
    'node-forge': { 1: '1.4.4' },
    picomatch: { 2: '2.3.2', 3: '3.0.2', 4: '4.0.7' },
    'source-map-js': { 1: '1.3.0' },
    terser: { 5: '5.51.4' },
    undici: { 6: '6.29.2' },
    yaml: { 2: '2.9.1' },
    tar: { 7: '7.5.24' },
  };
  for (const [name, majors] of Object.entries(floors)) {
    for (const [path, entry] of Object.entries(lock.packages)) {
      if (!path.endsWith(`/node_modules/${name}`) && path !== `node_modules/${name}`) continue;
      const floor = majors[semver.major(entry.version)];
      if (floor) assert.ok(semver.gte(entry.version, floor), `${path}: ${entry.version} < ${floor}`);
      assert.equal(require(join(root, path, 'package.json')).version, entry.version, path);
    }
  }
  // tar 8 breaks Expo's streaming npm-template API. Keep the upstream major until Expo adapts.
  assert.equal(semver.major(cliRequire('tar/package.json').version), 7);
  assert.equal(manifest.overrides['@expo/cli']?.tar, undefined);
  assert.equal(manifest.overrides['@expo/metro-config'].postcss, '8.5.35');
});

test('patched process and shell helpers preserve literal arguments', () => {
  const args = ['spaces here', 'line\nbreak', '$(not-a-command)', '; exit 1', "single'quote"];
  const quote = require('shell-quote');
  assert.deepEqual(quote.parse(quote.quote(args)), args);
  const result = require('cross-spawn').sync(process.execPath, [
    '-e', 'process.stdout.write(JSON.stringify(process.argv.slice(1)))', '--', ...args,
  ], { encoding: 'utf8', timeout: 5000 });
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(JSON.parse(result.stdout), args);
});

for (const fallback of [false, true]) {
  test(`Expo archive utility extracts gzip archives (${fallback ? 'npm tar fallback' : 'native tools'})`, async (t) => {
    if (!fallback && process.platform === 'win32') return t.skip('Windows always uses npm tar');
    const dir = await mkdtemp(join(tmpdir(), 'carmeet-archive-'));
    t.after(() => rm(dir, { recursive: true, force: true }));
    const source = join(dir, 'source');
    const output = join(dir, 'output');
    await mkdir(join(source, 'nested folder'), { recursive: true });
    await mkdir(output);
    await writeFile(join(source, 'nested folder', 'hello.txt'), 'archive smoke test\n');
    const input = join(dir, 'fixture.tgz');
    await tar.create({ cwd: source, file: input, gzip: true, portable: true }, ['nested folder']);
    // An empty PATH exercises Expo's real native-tool failure and JS fallback, without mocks.
    const result = spawnSync(process.execPath, ['-e',
      'require(process.argv[1]).extractAsync(process.argv[2], process.argv[3]).catch(e => { console.error(e); process.exitCode = 1; })',
      archiveUtility, input, output,
    ], {
      encoding: 'utf8', timeout: 10000,
      env: { ...process.env, ...(fallback ? { PATH: '' } : {}), EXPO_NO_DOTENV: '1', EXPO_NO_TELEMETRY: '1' },
    });
    assert.equal(result.status, 0, result.stderr);
    const diagnostic = result.stdout + result.stderr;
    if (process.platform !== 'win32') {
      if (fallback) assert.match(diagnostic, /falling back on JS tar module/);
      else assert.doesNotMatch(diagnostic, /falling back/);
    }
    assert.equal(await readFile(join(output, 'nested folder', 'hello.txt'), 'utf8'), 'archive smoke test\n');
  });
}

test('Expo npm-template extraction supports streaming, stripping, filtering and entry rewriting', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'carmeet-template-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const source = join(dir, 'source');
  await mkdir(join(source, 'package', 'ios', 'HelloWorld'), { recursive: true });
  await writeFile(join(source, 'package', 'ios', 'HelloWorld', 'readme.txt'), 'template contents');
  await writeFile(join(source, 'package', 'gitignore'), 'node_modules\n');
  await writeFile(join(source, 'package', 'excluded.txt'), 'not extracted');
  const input = join(dir, 'template.tgz');
  await tar.create({ cwd: source, file: input, gzip: true, portable: true }, ['package']);
  const output = join(dir, 'output');
  const { extractLocalNpmTarballAsync } = cliRequire('./build/src/utils/npm.js');
  const checksum = await extractLocalNpmTarballAsync(input, {
    cwd: output, name: 'SmokeTest', checksumAlgorithm: 'sha256',
    filter: (path) => !path.endsWith('excluded.txt'),
  });
  assert.equal(checksum, createHash('sha256').update(await readFile(input)).digest('hex'));
  assert.equal(await readFile(join(output, 'ios', 'SmokeTest', 'readme.txt'), 'utf8'), 'template contents');
  assert.equal(await readFile(join(output, '.gitignore'), 'utf8'), 'node_modules\n');
  assert.equal(existsSync(join(output, 'excluded.txt')), false);
});

test('Expo JS archive fallback rejects traversal and escaping links', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'carmeet-traversal-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const output = join(dir, 'output');
  await mkdir(output);
  await writeFile(join(dir, 'sentinel.txt'), 'unchanged');
  const chunks = [];
  for (const entry of [
    { path: '../sentinel.txt', type: 'File', body: 'overwritten' },
    { path: 'escape-link', type: 'SymbolicLink', linkpath: '..' },
    { path: 'escape-link/escaped.txt', type: 'File', body: 'escaped' },
    { path: 'hardlink.txt', type: 'Link', linkpath: '../sentinel.txt' },
    { path: 'safe.txt', type: 'File', body: 'safe' },
  ]) {
    const body = Buffer.from(entry.body ?? '');
    const header = new tar.Header({ ...entry, size: body.length, mode: 0o644 });
    header.encode();
    chunks.push(header.block, body, Buffer.alloc((512 - body.length % 512) % 512));
  }
  const input = join(dir, 'malicious.tar');
  await writeFile(input, Buffer.concat([...chunks, Buffer.alloc(1024)]));
  const result = spawnSync(process.execPath, ['-e',
    'require(process.argv[1]).extractAsync(process.argv[2], process.argv[3]).catch(e => { console.error(e); process.exitCode = 1; })',
    archiveUtility, input, output,
  ], {
    encoding: 'utf8', timeout: 10000,
    env: { ...process.env, PATH: '', EXPO_NO_DOTENV: '1', EXPO_NO_TELEMETRY: '1' },
  });
  assert.equal(result.status, 0, result.stderr);
  assert.equal(await readFile(join(dir, 'sentinel.txt'), 'utf8'), 'unchanged');
  assert.equal(existsSync(join(dir, 'escaped.txt')), false);
  assert.equal(existsSync(join(output, 'hardlink.txt')), false);
  assert.equal(await readFile(join(output, 'safe.txt'), 'utf8'), 'safe');
});
