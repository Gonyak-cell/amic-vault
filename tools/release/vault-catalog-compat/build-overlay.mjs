import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { Script } from 'node:vm';
import { candidateCommit, compileProviderModules, coreCandidatePaths, coreInputHashes, coreNewPaths, patchCore } from './core/core-patch.mjs';
import { liveSearchHashes, patchSearch } from './core/search-patch.mjs';
import { baseDigest, buildReadOverlay } from './read/build-read-overlay.mjs';

const livePlatformDigest = 'sha256:0c6ecc1da335db0ef6617eff55946f4a625a698d3e89cf335917b41f5045c5ed';
const runtimePrefix = 'app/apps/api/dist/';
const providerPath = 'modules/integrations/amic-os-vault-provider';
const preserve = [
  'amic-os-vault-client.controller.js',
  'amic-os-vault-client.service.js',
  'amic-os-vault-client-verification.service.js',
  'amic-os-vault-provider.controller.js',
  'amic-os-vault-provider.guard.js',
  'amic-os-vault-provider.service.js',
].map(file => `${providerPath}/${file}`);
const digest = bytes => createHash('sha256').update(bytes).digest('hex');
const ordered = entries => Object.fromEntries([...entries].sort(([left], [right]) => left.localeCompare(right, 'en')));

export function buildCatalogCompatibility({ liveImage, sourceRepo, outputDir, baseImage }) {
  assert.ok(typeof baseImage === 'string'
    && /^[0-9]{12}\.dkr\.ecr\.[a-z0-9-]+\.amazonaws\.com\/amic-vault-prod\/api@sha256:[a-f0-9]{64}$/u.test(baseImage)
    && baseImage.endsWith('@' + baseDigest), 'Pinned provider API ECR image is required');
  const input = JSON.parse(readFileSync(join(liveImage, 'manifest.json'), 'utf8'));
  assert.equal(input.indexDigest, baseDigest);
  assert.equal(input.platformDigest, livePlatformDigest);
  const runtime = join(liveImage, runtimePrefix);
  const revision = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: sourceRepo, encoding: 'utf8' }).trim();
  assert.match(revision, /^[a-f0-9]{40}$/u);
  execFileSync('git', ['merge-base', '--is-ancestor', candidateCommit, revision], { cwd: sourceRepo });
  execFileSync('git', ['diff', '--exit-code', candidateCommit, revision, '--', 'apps/api/src', 'packages', 'db/migrations'], { cwd: sourceRepo });

  const inputHashes = new Map([...Object.entries(coreInputHashes), ...liveSearchHashes]);
  const verifiedLive = new Map([...new Set([...inputHashes.keys(), ...preserve])].map(path => {
    const bytes = readFileSync(join(runtime, path));
    const sha256 = digest(bytes);
    assert.equal(sha256, input.files[runtimePrefix + path]?.sha256, `ECR manifest mismatch: ${path}`);
    if (inputHashes.has(path)) assert.equal(sha256, inputHashes.get(path), `Runtime patch baseline mismatch: ${path}`);
    return [path, bytes];
  }));
  for (const path of coreNewPaths) {
    assert.ok(!existsSync(join(runtime, path)), `New path already exists in the incumbent: ${path}`);
  }

  const candidate = compileProviderModules(sourceRepo, [...new Set([...coreCandidatePaths, ...liveSearchHashes.keys()])]);
  const modifications = [...patchCore(verifiedLive, candidate), ...patchSearch(verifiedLive, candidate)];
  mkdirSync(outputDir, { mode: 0o700 });
  const tree = join(outputDir, 'dist');
  const read = buildReadOverlay({ incumbentProvider: join(runtime, providerPath), sourceRepo, outputDir: tree });
  for (const [path, sha256] of Object.entries(read.input_sha256)) {
    assert.equal(sha256, input.files[runtimePrefix + path]?.sha256, `ECR manifest mismatch: ${path}`);
  }
  const outputHashes = new Map(Object.entries(read.output_sha256));
  for (const [path, content] of modifications) {
    assert.ok(/^(?:common|modules)\/(?:[a-z0-9-]+\/)+[a-z0-9.-]+\.js$/u.test(path), `Unsafe output path: ${path}`);
    assert.ok(!preserve.includes(path) && !outputHashes.has(path), `Duplicate or protected output path: ${path}`);
    const file = join(tree, path);
    mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
    writeFileSync(file, content, { flag: 'wx', mode: 0o644 });
    outputHashes.set(path, digest(content));
  }
  const output = ordered(outputHashes);
  for (const [path, sha256] of Object.entries(output)) {
    const bytes = readFileSync(join(tree, path));
    assert.equal(digest(bytes), sha256);
    new Script(bytes.toString('utf8'), { filename: path });
  }
  const dockerfile = [
    `FROM ${baseImage}`,
    ...Object.keys(output).map(path => `COPY --chmod=0644 dist/${path} /${runtimePrefix}${path}`),
    `LABEL org.opencontainers.image.revision="${revision}"`,
    '',
  ].join('\n');
  const receipt = {
    base_image: baseImage,
    platform_digest: livePlatformDigest,
    source_revision: revision,
    reference_commit: candidateCommit,
    dockerfile_sha256: digest(dockerfile),
    patched_files_sha256: output,
    retained_production_files_sha256: ordered(preserve.map(path => [path, digest(verifiedLive.get(path))])),
  };
  writeFileSync(join(outputDir, 'Dockerfile'), dockerfile, { flag: 'wx', mode: 0o644 });
  writeFileSync(join(outputDir, 'manifest.json'), JSON.stringify(receipt, null, 2) + '\n', { flag: 'wx', mode: 0o600 });
  return receipt;
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const [liveImage, sourceRepo, outputDir, baseImage, ...extra] = process.argv.slice(2);
  assert.ok(liveImage && sourceRepo && outputDir && baseImage && !extra.length,
    'usage: node build-overlay.mjs <verified-ecr-extract> <git-repo> <new-output-directory> <pinned-provider-api-image>');
  const receipt = buildCatalogCompatibility({ liveImage, sourceRepo, outputDir, baseImage });
  console.log(JSON.stringify({ source_revision: receipt.source_revision, patched_path_count: Object.keys(receipt.patched_files_sha256).length }));
}
