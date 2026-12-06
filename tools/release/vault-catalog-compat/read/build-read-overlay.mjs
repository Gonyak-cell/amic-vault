import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

export const baseDigest = 'sha256:956b5b9130d9418576adf61e93bb38f11bcd95c69d248ed220ae41203a18719d';
const sourceSha = 'd5d51ce466f97c74048ee8250f9bc0724c8308c5';
const location = 'modules/integrations/amic-os-vault-provider';
const controllerFile = 'amic-os-vault-read.controller.js';
const serviceFile = 'amic-os-vault-read.service.js';
const emailFile = 'email-read.cjs';
const baselines = Object.freeze({
  [controllerFile]: 'e9ee5f5c02cd9bf9b475e884b9b91d24197d6c65b6c8538669b66c30aab1bc39',
  [serviceFile]: '437b2bcc991bf0362e7b8edaaf259259e1b0c2e46d58115c67dc43dd32ae29d1',
  [emailFile]: '6be2f99159cba7cb6322153214c61697f60ea50b18e8e7d01f669e37d66ea2c6',
});
const hash = (value) => createHash('sha256').update(value).digest('hex');

function replace(source, anchor, replacement) {
  assert.equal(source.split(anchor).length, 2, 'missing or ambiguous overlay anchor: ' + anchor);
  return source.replace(anchor, () => replacement);
}

function slice(source, start, end) {
  assert.equal(source.split(start).length, 2, 'missing or ambiguous reference start: ' + start);
  const from = source.indexOf(start);
  const to = source.indexOf(end, from + start.length);
  assert.ok(to > from, 'missing or invalid reference end: ' + end);
  return source.slice(from, to);
}

function compileReference(sourceRepo, file) {
  const require = createRequire(join(sourceRepo, 'package.json'));
  const ts = require('typescript');
  assert.equal(ts.version, '5.9.3');
  const sourcePath = 'apps/api/src/' + location + '/' + file.replace(/\.js$/u, '.ts');
  const source = execFileSync('git', ['-C', sourceRepo, 'show', sourceSha + ':' + sourcePath], { encoding: 'utf8' });
  const emitted = ts.transpileModule(source, {
    fileName: sourcePath,
    reportDiagnostics: true,
    compilerOptions: {
      target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS, esModuleInterop: true,
      experimentalDecorators: true, emitDecoratorMetadata: true,
    },
  });
  assert.deepEqual(emitted.diagnostics, []);
  return { content: emitted.outputText, sourceHash: hash(source) };
}

function controllerOverlay(live, reference) {
  let patched = replace(live, 'const preview_service_1 =', 'const shared_1 = require("@amic-vault/shared");\nconst preview_service_1 =');
  patched = replace(patched, 'function invalid()', slice(reference, 'const mimeType =', 'function invalid()') + 'function invalid()');
  patched = replace(patched, slice(patched, 'function parseList(value)', 'function parseSearch(value)'),
    slice(reference, 'function optionalSearchText', 'function parseVersions(value)')
      .replace('function parseSearch(value)', 'function parseCatalogSearch(value)'));
  patched = replace(patched, 'function parseSearch(value) {', `function parseSearch(value) {
    const input = object(value);
    if (!Object.hasOwn(input, 'catalog_view')) return parseLegacySearch(input);
    const parsed = parseCatalogSearch(input);
    return parsed.mimeTypes?.length === 1 && parsed.mimeTypes[0] === 'message/rfc822'
        ? require("./email-read.cjs").parseCatalogEmail(parsed, input)
        : parsed;
}
function parseLegacySearch(value) {`);
  patched = replace(patched, "        ...inactiveKeys,\n", "        ...inactiveKeys,\n        ...(Object.hasOwn(input, 'folder_id') ? ['folder_id'] : []),\n");
  patched = replace(patched, "    const dateBasis = input.date_basis ?? 'created_or_modified';", `    const dateBasis = input.date_basis ?? 'created_or_modified';
    const mappedMatterId = matterId(input.lawos_matter_id);
    const folderId = Object.hasOwn(input, 'folder_id') ? parseUuid(input.folder_id) : null;
    if (folderId && !mappedMatterId) throw invalid();`);
  patched = replace(patched, "lawosMatterId: matterId(input.lawos_matter_id),", `lawosMatterId: mappedMatterId,
        ...(folderId ? { folderId } : {}),`);
  patched = replace(patched, '{ optionalDate, principalAccountLedgerId, matterId, page });', '{ optionalDate, principalAccountLedgerId, matterId, page, parseUuid });');
  patched = replace(patched, 'function principal(request)', slice(reference, 'function parseFolders(value)', 'function principal(request)') + 'function principal(request)');
  patched = replace(patched, '    search(request, body) {', slice(reference, '    folders(request, body) {', '    search(request, body) {') + '    search(request, body) {');
  patched = replace(patched, '    preparePreview(request, body) {', slice(reference, '    latest(request, body) {', '    preparePreview(request, body) {') + '    preparePreview(request, body) {');
  const foldersDecorator = slice(reference, "__decorate([\n    (0, common_1.Post)('folders')", "__decorate([\n    (0, common_1.Post)('search')");
  const latestDecorator = slice(reference, "__decorate([\n    (0, common_1.Post)('latest')", "__decorate([\n    (0, common_1.Post)('preview-prepare')")
    .replace(/typeof \(_e = typeof Promise !== "undefined" && Promise\) === "function" \? _e : Object/u, 'Promise');
  patched = replace(patched, "__decorate([\n    (0, common_1.Post)('search')", foldersDecorator + "__decorate([\n    (0, common_1.Post)('search')");
  return replace(patched, "__decorate([\n    (0, common_1.Post)('preview-prepare')", latestDecorator + "__decorate([\n    (0, common_1.Post)('preview-prepare')");
}

function serviceOverlay(live, reference) {
  let patched = replace(live, 'function permissionDenied()', `const document_folder_service_1 = require("../../document/document-folder.service");
const promoted_file_guard_1 = require("../../file-security/promoted-file.guard");
const search_filter_builder_1 = require("../../search/query/search-filter.builder");
const amic_os_vault_provider_contract_1 = require("./amic-os-vault-provider.contract");
const amic_os_vault_upload_contract_1 = require("./amic-os-vault-upload.contract");
${slice(reference, 'const vaultMimeTypePattern =', 'const providerEmailScanPageSize =')}function permissionDenied()`);
  const latestHelpers = slice(reference, 'function isSerializationFailure(', 'function previewUnavailable()')
    + slice(reference, 'function displayText(', 'function emailCriteria(');
  patched = replace(patched, 'function previewUnavailable()', latestHelpers + 'function previewUnavailable()');
  patched = replace(patched, 'documentVersions, permissionService, storageService) {', 'documentVersions, permissionService, storageService, documentFolders) {\n        this.documentFolders = documentFolders;');
  patched = replace(patched, '    async list(principal, input) {', slice(reference, '    async folders(principal, input) {', '    async list(principal, input) {') + `    async assertFolder(principal, matterId, folderId) {
        if (!folderId) return;
        if (!matterId) throw permissionDenied();
        const folders = await this.documentFolders.listFolders(principal.actorUserId, matterId);
        if (!folders.some((folder) => folder.folderId === folderId)) throw permissionDenied();
    }
    async list(principal, input) {`);
  patched = replace(patched, '    async preparePreview(principal, input, enqueue) {', slice(reference, '    async latest(principal, input) {', '    async preparePreview(principal, input, enqueue) {') + '    async preparePreview(principal, input, enqueue) {');
  patched = replace(patched, "        const filters = {\n            versionStatus: 'current',", `        await this.assertFolder(principal, vaultMatterId, input.folderId);
        const catalog = input.catalogView === 'vault';
        const bodyQuery = catalog ? input.bodyQuery : null;
        if (bodyQuery) {
            const result = await this.auditService.transaction(principal.tenantId, (tx) => tx.query(
                "SELECT to_regclass('public.amic_os_vault_ocr_pages') IS NOT NULL AS available",
            ));
            if (result.rows.length !== 1 || result.rows[0].available !== true) {
                throw new common_1.ServiceUnavailableException({
                    code: 'EML_BODY_SEARCH_UNAVAILABLE',
                    reason: 'BODY_SOURCE_AUTHORITY_UNAVAILABLE',
                });
            }
        }
        if (bodyQuery && input.mimeTypes?.length === 1 && input.mimeTypes[0] === 'text/plain') {
            const enabled = await this.auditService.transaction(principal.tenantId, (tx) => tx.query(
                "SELECT settings_json->>'emailBodySearchEnabled' AS enabled FROM tenants WHERE tenant_id = $1::uuid LIMIT 1",
                [principal.tenantId],
            ));
            if (enabled.rows.length !== 1 || enabled.rows[0].enabled === 'false') {
                throw new common_1.ServiceUnavailableException({
                    code: 'EML_BODY_SEARCH_UNAVAILABLE',
                    reason: 'EMAIL_BODY_INDEX_DISABLED',
                });
            }
        }
        const searchQuery = bodyQuery ?? input.query;
        const filters = {
            versionStatus: 'current',
            ...(catalog && input.folderId ? { folderId: input.folderId } : {}),
            ...(catalog && input.dateBasis ? { dateBasis: input.dateBasis } : {}),
            ...(catalog && input.mimeTypes?.length ? { mimeType: input.mimeTypes } : {}),
            ...(catalog && input.matterCode ? { matterCode: input.matterCode } : {}),
            ...(catalog && input.matterName ? { matterName: input.matterName } : {}),
            ...(catalog && input.clientCode ? { clientCode: input.clientCode } : {}),
            ...(catalog && input.clientName ? { clientName: input.clientName } : {}),
            ...(catalog && input.tags?.length ? { tags: input.tags } : {}),`);
  patched = replace(patched, `{ ...(input.query ? { query: input.query } : {}), mode: 'keyword', target: 'all',
                sortBy: input.sortBy ?? (input.query ? 'relevance' : 'updated_desc'), groupBy: 'none', filters,`, `{ ...(searchQuery ? { query: searchQuery } : {}), mode: 'keyword', target: bodyQuery ? 'body' : 'all',
                ...(catalog ? { catalogView: 'vault' } : {}),
                sortBy: input.sortBy ?? (searchQuery ? 'relevance' : 'updated_desc'), groupBy: 'none', filters,`);
  patched = replace(patched, 'for (const item of await this.projectExactVersions(principal, response.results)) {', `for (const item of await this.projectExactVersions(principal, response.results, input)) {
                if (catalog && input.metadataCodes?.length && !input.metadataCodes.includes(
                    input.codeBasis === 'legacy' ? item.metadata_code : item.matter_code,
                )) continue;`);
  const ocrProjection = slice(reference, "            CASE WHEN cd.extraction_method = 'ocr' THEN", '          FROM documents d\n');
  const ocrJoins = slice(reference, '          LEFT JOIN canonical_documents cd\n', '          LEFT JOIN users creator\n');
  patched = replace(patched, '            ) AS lawos_matter_id\n          FROM documents d\n',
    "            ) AS lawos_matter_id\n            ${input.bodyQuery ? ', ' + "
    + JSON.stringify(ocrProjection) + " : ''}\n          FROM documents d\n");
  patched = replace(patched, '           AND f.file_object_id = dv.file_object_id\n          WHERE d.tenant_id =',
    "           AND f.file_object_id = dv.file_object_id\n          ${input.bodyQuery ? "
    + JSON.stringify(ocrJoins) + " : ''}\n          WHERE d.tenant_id =");
  patched = replace(patched, '    async projectExactVersions(principal, results) {', `    async projectExactVersions(principal, results, input = {}) {
        const catalog = input.catalogView === 'vault';`);
  patched = replace(patched, '            f.normalized_filename,\n', `            f.normalized_filename,
            \${catalog ? 'd.matter_id, f.sha256 AS file_sha256, f.original_filename, d.amic_os_filename, d.amic_os_metadata_code,' : ''}
`);
  patched = replace(patched, `            AND d.status <> 'deleted'
            AND NOT EXISTS (`, `            AND d.status <> 'deleted'
            \${input.folderId ? 'AND d.folder_id = $3::uuid' : ''}
            AND NOT EXISTS (`);
  patched = replace(patched, '        `, [principal.tenantId, documentIds]));', '        `, [principal.tenantId, documentIds, ...(input.folderId ? [input.folderId] : [])]));');
  patched = replace(patched, '        const emitted = new Set();\n        return results.flatMap((item) => {', `        const readable = new Set();
        if (catalog && !input.emailCriteria) {
            const subject = { tenantId: principal.tenantId, userId: principal.actorUserId };
            const matterReads = new Map();
            const candidates = results.filter((item) => {
                const exact = exactByDocument.get(item.documentId);
                return exact && exact.version_id === item.versionId && exact.matter_id === item.matterId;
            });
            for (let offset = 0; offset < candidates.length; offset += 16) {
                await Promise.all(candidates.slice(offset, offset + 16).map(async ({ matterId, documentId }) => {
                    try {
                        if (!matterReads.has(matterId)) {
                            matterReads.set(matterId, this.permissionService.canReadMatter(subject, matterId));
                        }
                        if ((await matterReads.get(matterId)).effect === 'ALLOW'
                            && (await this.permissionService.canReadDocument(subject, documentId)).effect === 'ALLOW') {
                            readable.add(documentId);
                        }
                    } catch {
                        // A failed refresh is treated as a revoked read.
                    }
                }));
            }
        }
        const emitted = new Set();
        return results.flatMap((item) => {`);
  patched = replace(patched, '                || exact.version_id !== item.versionId\n', `                || exact.version_id !== item.versionId
                || (catalog && (exact.matter_id !== item.matterId || exact.file_sha256 !== exact.sha256
                    || (!input.emailCriteria && !readable.has(item.documentId))))
                || (input.bodyQuery && exact.ocr_search_current !== true)\n`);
  patched = replace(patched, '            emitted.add(item.documentId);\n            return [{', String.raw`            const registeredName = catalog ? exact.amic_os_filename ?? exact.normalized_filename : exact.normalized_filename;
            if (catalog && (0, search_filter_builder_1.isVaultCatalogJsonFile)(
                registeredName, exact.mime_type, exact.original_filename, exact.normalized_filename,
            )) {
                throw new common_1.ServiceUnavailableException({ code: 'VAULT_READ_PROVIDER_RESPONSE_INVALID' });
            }
            const filename = catalog ? displayText(registeredName, 240) : registeredName;
            if (catalog && (!filename || /[\\/\p{Cc}\p{Cf}]/u.test(filename))) return [];
            emitted.add(item.documentId);
            return [{`);
  patched = replace(patched, 'filename: exact.normalized_filename,', 'filename,');
  patched = replace(patched, 'metadata_code: null,', `metadata_code: catalog && typeof exact.amic_os_metadata_code === 'string'
                        && /^[A-Za-z0-9][A-Za-z0-9._:-]{0,63}$/u.test(exact.amic_os_metadata_code)
                        ? exact.amic_os_metadata_code : null,`);
  return replace(patched, '    __metadata("design:paramtypes", [', `    __param(11, (0, common_1.Inject)(document_folder_service_1.DocumentFolderService)),
    __metadata("design:paramtypes", [`);
}

function emailOverlay(live) {
  let patched = replace(live, 'const instant=value=>', String.raw`function parseCatalogEmail(input, raw) {
  if (input.catalogView !== 'vault' || (raw.date_basis != null && raw.date_basis !== 'created') || input.sortBy) fail();
  if (input.bodyQuery) {
    throw new ServiceUnavailableException({code:'EML_BODY_SEARCH_UNAVAILABLE',reason:'RAW_EML_BODY_SEARCH_UNAVAILABLE'});
  }
  if (input.query?.includes('@') && !/^[^\s@<>;,]+@[a-z0-9.-]+$/iu.test(input.query)) fail();
  return { ...input, emailCriteria: {
    dateBasis: input.emailDateBasis ?? 'event_at', sort: input.emailSort ?? 'event_at',
    sortOrder: input.emailSortOrder ?? 'desc', direction: input.emailDirection ?? null,
  } };
}
const instant=value=>`);
  patched = replace(patched, "const { BadRequestException, ForbiddenException }", "const { BadRequestException, ForbiddenException, ServiceUnavailableException }");
  patched = replace(patched, "'email_direction','code_basis','metadata_codes'];", "'email_direction','code_basis','metadata_codes','folder_id'];");
  patched = replace(patched, "  return {accountLedgerId:helpers.principalAccountLedgerId(input.principal),lawosMatterId:helpers.matterId(input.lawos_matter_id),", `  const lawosMatterId=helpers.matterId(input.lawos_matter_id);
  const folderId=Object.hasOwn(input,'folder_id')?helpers.parseUuid(input.folder_id):null;
  if(folderId&&!lawosMatterId)fail();
  return {accountLedgerId:helpers.principalAccountLedgerId(input.principal),lawosMatterId,...(folderId?{folderId}:{}),`);
  patched = replace(patched, ' const subject={', ` if(input.folderId) await bounded(service.assertFolder(principal,matterId,input.folderId),deadline);
 const subject={`);
  patched = replace(patched, " const criteria=input.emailCriteria,visible=[],seen=new Set();let exhausted=false,candidates=0,headerReads=0;", ` const criteria=input.emailCriteria,visible=[],seen=new Set();let exhausted=false,candidates=0,headerReads=0;
 const catalog=input.catalogView==='vault';
 const filters={versionStatus:'current',documentType:['email'],...(matterId?{matterId}:{}),
   ...(catalog&&input.folderId?{folderId:input.folderId}:{}),
   ...(catalog&&input.matterCode?{matterCode:input.matterCode}:{}),
   ...(catalog&&input.matterName?{matterName:input.matterName}:{}),
   ...(catalog&&input.clientCode?{clientCode:input.clientCode}:{}),
   ...(catalog&&input.clientName?{clientName:input.clientName}:{}),
   ...(catalog&&input.tags?.length?{tags:input.tags}:{})};`);
  patched = replace(patched, "filters:{versionStatus:'current',documentType:['email'],...(matterId?{matterId}:{})},page,pageSize:50", "filters,...(catalog?{catalogView:'vault'}:{}),page,pageSize:50");
  patched = replace(patched, 'service.projectExactVersions(principal,response.results)', 'service.projectExactVersions(principal,response.results,input)');
  patched = replace(patched, '   if(seen.has(item.document_id))continue;', `   if(seen.has(item.document_id))continue;
   if(catalog&&input.metadataCodes?.length&&!input.metadataCodes.includes(
      input.codeBasis==='legacy'?item.metadata_code:item.matter_code,
   ))continue;`);
  return replace(patched, 'module.exports={parseEmail,readEmail};', 'module.exports={parseEmail,parseCatalogEmail,readEmail};');
}

export function buildReadOverlay({ incumbentProvider, sourceRepo, outputDir }) {
  const snapshots = Object.fromEntries(Object.entries(baselines).map(([file, expected]) => {
    const current = readFileSync(join(incumbentProvider, file), 'utf8');
    assert.equal(hash(current), expected, 'unexpected incumbent file digest: ' + file);
    return [file, current];
  }));
  const ctrl = compileReference(sourceRepo, controllerFile);
  const svc = compileReference(sourceRepo, serviceFile);
  const outputs = {
    [controllerFile]: controllerOverlay(snapshots[controllerFile], ctrl.content),
    [serviceFile]: serviceOverlay(snapshots[serviceFile], svc.content),
    [emailFile]: emailOverlay(snapshots[emailFile]),
  };
  const runtimeRoot = join(outputDir, location);
  mkdirSync(runtimeRoot, { recursive: true, mode: 0o700 });
  for (const [file, content] of Object.entries(outputs)) writeFileSync(join(runtimeRoot, file), content, { flag: 'wx', mode: 0o600 });
  const manifest = {
    base_digest: baseDigest,
    reference_commit: sourceSha,
    reference_source_sha256: { [controllerFile]: ctrl.sourceHash, [serviceFile]: svc.sourceHash },
    input_sha256: Object.fromEntries(Object.entries(baselines).map(([file, sha]) => [location + '/' + file, sha])),
    output_sha256: Object.fromEntries(Object.entries(outputs).map(([file, content]) => [location + '/' + file, hash(content)])),
  };
  writeFileSync(join(outputDir, 'read-manifest.json'), JSON.stringify(manifest, null, 2) + '\n', { flag: 'wx', mode: 0o600 });
  return manifest;
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const [incumbentProvider, sourceRepo, outputDir, ...extra] = process.argv.slice(2);
  assert.ok(incumbentProvider && sourceRepo && outputDir && !extra.length,
    'usage: node build-read-overlay.mjs <incumbent-provider-directory> <source-repo> <output-dir>');
  buildReadOverlay({ incumbentProvider, sourceRepo, outputDir });
}
