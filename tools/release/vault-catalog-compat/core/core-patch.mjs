import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { resolve } from 'node:path';

const provider = 'modules/integrations/amic-os-vault-provider';
const metadataController = `${provider}/amic-os-vault-metadata.controller.js`;
const metadataService = `${provider}/amic-os-vault-metadata.service.js`;
const providerModule = `${provider}/amic-os-vault-provider.module.js`;
const externalService = 'modules/external/external.service.js';
const databaseService = 'common/db/database.service.js';
const tenantDataSource = 'common/db/tenant-aware-datasource.js';

export const candidateCommit = 'd5d51ce466f97c74048ee8250f9bc0724c8308c5';
const compilerSha256 = '3ae902c92cc44dace175c0e69e13a4b0899f6983c6121d76b9ab8dd5795e7675';

export const coreInputHashes = Object.freeze({
  [providerModule]: '06a8c4904ee0fef23c70066a744967ea20aa5dafe529d0185246ee8f4e6e2eb1',
  [externalService]: 'fd9c5e59edd058a9700a5c953a3130e9f22675f78273e4c4f03992d027a468e9',
  [databaseService]: '283d4ec40c13ead7ec3f3a3ebbbfa4e05bd9f6f391f34f1da41c802e769d67a7',
  [tenantDataSource]: '02ac4dea7d6f68397ede51e6db57d338f233bb21b2951b111873bbb87baa2ca7',
});

export const coreCandidatePaths = Object.freeze([
  metadataController, metadataService, externalService, databaseService, tenantDataSource,
]);

export const coreNewPaths = Object.freeze([metadataController, metadataService]);

function sha256(source) {
  return createHash('sha256').update(source).digest('hex');
}

export function compileProviderModules(repository, paths) {
  const require = createRequire(resolve(repository, 'package.json'));
  const compiler = require.resolve('typescript');
  if (sha256(readFileSync(compiler)) !== compilerSha256) throw Error('Unexpected TypeScript compiler');
  const ts = require(compiler);
  return new Map(paths.map(path => {
    if (!/^(?:common|modules)\/(?:[a-z0-9-]+\/)+[a-z0-9.-]+\.js$/u.test(path)) {
      throw Error(`Invalid provider module path: ${path}`);
    }
    const file = `apps/api/src/${path.replace(/\.js$/u, '.ts')}`;
    const source = execFileSync('git', ['show', `${candidateCommit}:${file}`], {
      cwd: repository, encoding: 'utf8',
    });
    const compiled = ts.transpileModule(source, {
      fileName: file,
      reportDiagnostics: true,
      compilerOptions: {
        target: ts.ScriptTarget.ES2022,
        module: ts.ModuleKind.CommonJS,
        moduleResolution: ts.ModuleResolutionKind.Node10,
        experimentalDecorators: true,
        emitDecoratorMetadata: true,
        esModuleInterop: true,
        resolveJsonModule: true,
      },
    });
    const diagnostics = compiled.diagnostics.filter(item => item.category === ts.DiagnosticCategory.Error);
    if (diagnostics.length) throw Error(ts.formatDiagnostics(diagnostics, {
      getCanonicalFileName: name => name,
      getCurrentDirectory: () => repository,
      getNewLine: () => '\n',
    }));
    return [path, compiled.outputText];
  }));
}

function once(source, anchor) {
  const index = source.indexOf(anchor);
  if (index < 0 || source.indexOf(anchor, index + anchor.length) >= 0) {
    throw Error(`Patch anchor absent or repeated: ${anchor}`);
  }
  return index;
}

function replace(source, anchor, replacement) {
  const index = once(source, anchor);
  return source.slice(0, index) + replacement + source.slice(index + anchor.length);
}

function take(source, from, until) {
  const start = once(source, from);
  const end = once(source, until);
  if (end <= start) throw Error(`Unexpected patch anchor order: ${from}`);
  return source.slice(start, end);
}

function patchProviderModule(source) {
  const verification = 'const amic_os_vault_client_verification_service_1 = require("./amic-os-vault-client-verification.service");';
  const module = replace(source, verification, `${verification}
const amic_os_vault_metadata_controller_1 = require("./amic-os-vault-metadata.controller");
const amic_os_vault_metadata_service_1 = require("./amic-os-vault-metadata.service");`);
  const controllers = '        controllers: [\n';
  const providers = '        providers: [\n';
  return replace(replace(module, controllers, `${controllers}            amic_os_vault_metadata_controller_1.AmicOsVaultMetadataController,\n`),
    providers, `${providers}            amic_os_vault_metadata_service_1.AmicOsVaultMetadataService,\n`);
}

function patchExternalService(source, compiled) {
  const anchor = '    async documentShareTarget(ctx, matterId, documentId, versionId) {';
  const latest = take(compiled, '    async authorizeInternalLatestDocument(ctx, matterId, documentId) {', anchor);
  return replace(source, anchor, latest + anchor);
}

function patchDatabaseService(source, compiled) {
  const denied = 'function denied() {';
  const satisfies = take(compiled, 'function isolationLevelSatisfies(active, requested) {', denied);
  return replace(replace(source, denied, satisfies + denied),
    `            if (options.isolationLevel === 'repeatable read' &&
                activeScope.isolationLevel !== 'repeatable read') {`,
    '            if (!isolationLevelSatisfies(activeScope.isolationLevel, options.isolationLevel)) {');
}

function patchTenantDataSource(source, compiled) {
  const begin = take(compiled, "        await client.query(options.isolationLevel === 'serializable'", '        try {');
  return replace(source,
    "        await client.query(options.isolationLevel === 'repeatable read' ? 'BEGIN ISOLATION LEVEL REPEATABLE READ' : 'BEGIN');\n",
    begin);
}

export function patchCore(live, candidate) {
  for (const [path, hash] of Object.entries(coreInputHashes)) {
    const source = live.get(path);
    if (source === undefined || sha256(source) !== hash) throw Error(`Unexpected live module: ${path}`);
  }
  for (const path of coreNewPaths) {
    if (live.has(path)) throw Error(`Expected an absent live module: ${path}`);
  }
  for (const path of coreCandidatePaths) {
    if (typeof candidate.get(path) !== 'string') throw Error(`Missing compiled module: ${path}`);
  }
  return new Map([
    [providerModule, patchProviderModule(live.get(providerModule).toString())],
    [externalService, patchExternalService(live.get(externalService).toString(), candidate.get(externalService))],
    [databaseService, patchDatabaseService(live.get(databaseService).toString(), candidate.get(databaseService))],
    [tenantDataSource, patchTenantDataSource(live.get(tenantDataSource).toString(), candidate.get(tenantDataSource))],
    ...coreNewPaths.map(path => [path, candidate.get(path)]),
  ]);
}
