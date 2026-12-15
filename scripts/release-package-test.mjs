// Build first. Install the actual tarball and exact official host into a fresh
// directory; never install into a user's DSH profile or reuse its credentials.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { closeSync, mkdirSync, mkdtempSync, openSync, readFileSync, cpSync, existsSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname, relative, isAbsolute } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('../', import.meta.url));
const manifest = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'));
const npmCli = process.env.npm_execpath;
assert.ok(npmCli && existsSync(npmCli), 'Run through npm run test:release');
const temp = realpathSync(mkdtempSync(join(tmpdir(), 'bridge-release-')));
// The service fixture imports these directly and cannot rely on npm hoisting
// dependencies from inside the official CLI's bundle graph.
const fixturePackages = [
  '@deepseek-ai/dsh-agent-loop', '@deepseek-ai/dsh-session-persistence-jsonl',
  '@deepseek-ai/dsh-session-projection', '@deepseek-ai/dsh-system-prompt',
  '@deepseek-ai/dsh-tools', '@deepseek-ai/dsh-user-questions', '@deepseek-ai/dsh-user-approval',
];
// Pin every union peer to the CLI version so npm resolves a coherent host
// graph even when the other supported prerelease is newer.
const hostPackages = ['@deepseek-ai/dsh', ...fixturePackages,
  ...Object.keys(manifest.peerDependencies).filter((name) => name.startsWith('@deepseek-ai/dsh-'))];
function run(args, cwd, { stdout = 'inherit', timeout = 300000 } = {}) {
  const result = spawnSync(process.execPath, args, {
    cwd, windowsHide: true, stdio: ['inherit', stdout, 'inherit'], timeout,
  });
  if (result.error) throw result.error;
  assert.equal(result.status, 0, `Subprocess failed: ${args[0]} (exit ${result.status})`);
}
try {
  const packReport = join(temp, 'pack.json');
  const stdout = openSync(packReport, 'w');
  try {
    run([npmCli, 'pack', '--json', '--ignore-scripts', '--pack-destination', temp], root, { stdout });
  } finally {
    closeSync(stdout);
  }
  const [pack] = JSON.parse(readFileSync(packReport, 'utf8'));
  assert.equal(pack.version, manifest.version);
  assert.ok(pack.files.every(({ path }) => !/(^test\/|test-tmp|openai-codex-oss-application|node_modules|\.env(?:\.|$)|\.(pem|key)$)/i.test(path)));
  const packedPaths = new Set(pack.files.map(({ path }) => path));
  for (const path of ['lib/index.js', 'lib/client.js', 'lib/types/index.d.ts', 'cordis.patch.yml', 'LICENSE']) {
    assert.ok(packedPaths.has(path), `Missing package entry: ${path}`);
  }
  const hostVersions = manifest.peerDependencies['@deepseek-ai/dsh-agent'].split(/\s*\|\|\s*/);
  const isolation = Number(process.versions.node.split('.')[0]) === 22
    ? '--experimental-test-isolation=none' : '--test-isolation=none';
  for (const hostVersion of hostVersions) {
    assert.match(hostVersion, /^\d+\.\d+\.\d+-rc\.\d+$/);
    const hostDir = join(temp, hostVersion);
    mkdirSync(hostDir);
    // Fresh Windows runners can need more than five minutes to fetch a host graph.
    run([npmCli, 'install', '--prefix', hostDir, '--ignore-scripts', '--no-audit', '--no-fund', '--package-lock=false',
      join(temp, pack.filename), ...hostPackages.map((name) => `${name}@${hostVersion}`)], hostDir, { timeout: 600000 });
    const modules = join(hostDir, 'node_modules');
    const installed = join(modules, manifest.name);
    assert.equal(JSON.parse(readFileSync(join(installed, 'package.json'))).version, manifest.version);
    assert.equal(JSON.parse(readFileSync(join(modules, '@deepseek-ai/dsh/package.json'))).version, hostVersion);
    // Tests resolve both ../../lib and official dependencies from the installed
    // package. Copy only synthetic tests, never source/lib from the checkout.
    cpSync(join(root, 'test/integration'), join(installed, 'test/integration'), { recursive: true });
    run([isolation, '--test', 'test/integration/dsh-host.test.mjs', 'test/integration/dsh-cli.test.mjs'], installed);
    console.log(`PACKED_RELEASE_OK ${manifest.name}@${manifest.version}: ${pack.files.length} files; DSH ${hostVersion}`);
  }
  console.log(`Package integrity: ${pack.integrity}`);
} finally {
  const boundary = relative(realpathSync(tmpdir()), temp);
  assert.ok(boundary && !boundary.startsWith('..') && !isAbsolute(boundary));
  assert.equal(dirname(temp), realpathSync(tmpdir()));
  rmSync(temp, { recursive: true, force: true });
}
