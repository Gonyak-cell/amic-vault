import { createHash } from 'node:crypto';

const filterPath = 'modules/search/query/search-filter.builder.js';
const queryPath = 'modules/search/query/search-query.builder.js';
const servicePath = 'modules/search/search.service.js';

export const liveSearchHashes = new Map([
  [filterPath, 'd4dc20091805cbce81f7471c50a9b2c62f77da534797318ccbecf9936d53ed2a'],
  [queryPath, '85d65ea4b2aef8cf5b1f92f4d4f27744ba769c382cefc6608a4bae2c84c54db7'],
  [servicePath, '310c33ffa4445c3f53982a52bb74a1cc247dbc26e94c2435155434f5d0cf2bd8'],
]);

function verifiedLive(input, path) {
  const bytes = input.get(path);
  if (!bytes || createHash('sha256').update(bytes).digest('hex') !== liveSearchHashes.get(path)) {
    throw new Error('Incumbent search input hash mismatch: ' + path);
  }
  return String(bytes);
}

function compiledCandidate(input, path) {
  const bytes = input.get(path);
  if (!bytes) throw new Error('Missing committed compiled search input: ' + path);
  return String(bytes);
}

function position(source, anchor) {
  const start = source.indexOf(anchor);
  if (start < 0 || source.indexOf(anchor, start + anchor.length) >= 0) {
    throw new Error('Search overlay anchor mismatch: ' + anchor);
  }
  return start;
}

function replaceOne(source, anchor, value) {
  const start = position(source, anchor);
  return source.slice(0, start) + value + source.slice(start + anchor.length);
}

function section(source, from, to) {
  const start = position(source, from);
  const end = position(source, to);
  if (end <= start) throw new Error('Search overlay section order mismatch: ' + from);
  return source.slice(start, end);
}

function replaceSection(source, from, to, value) {
  return replaceOne(source, section(source, from, to), value);
}

function patchFilter(live, candidate) {
  const cryptoImport = 'const node_crypto_1 = require("node:crypto");\n';
  position(candidate, cryptoImport);
  const extraction = 'exports.searchExtractionStatusSql = ' + String.fromCharCode(96);
  const catalogHelpers = section(candidate, 'function isVaultCatalogJsonFile(', extraction);
  const withCurrentScope = replaceOne(catalogHelpers, "    AND catalog_version.version_id = idx.version_id\n",
    [
      '    AND catalog_version.version_id = idx.version_id',
      '    AND catalog_version.version_status = idx.version_status',
      '    AND catalog_document.matter_id = idx.matter_id',
      '    AND catalog_document.status = idx.document_status',
      "    AND catalog_document.status <> 'deleted'",
      '',
    ].join('\n'));
  const validator = [
    'function parseVaultCatalogFilters(input) {',
    '    const { folderId, clientCode, mimeType, tags, dateBasis, ...legacy } = input;',
    '    const validated = shared_1.searchFiltersSchema.parse(legacy);',
    '    const invalid = () => new common_1.BadRequestException({ code: "VALIDATION_FAILED" });',
    '    if (folderId !== undefined) {',
    '        if (!validated.matterId) throw invalid();',
    '        shared_1.searchFiltersSchema.parse({ matterId: folderId });',
    '    }',
    '    if (clientCode !== undefined) shared_1.searchFiltersSchema.parse({ matterCode: clientCode });',
    '    if (mimeType !== undefined) {',
    '        const values = Array.isArray(mimeType) ? mimeType : [mimeType];',
    '        if (!values.length || values.length > 32 || new Set(values).size !== values.length || values.some((value) =>',
    '            typeof value !== "string" || value.length > 255 || !/^[A-Za-z0-9!#$&^_.+-]+\\/[A-Za-z0-9!#$&^_.+-]+$/u.test(value))) {',
    '            throw invalid();',
    '        }',
    '    }',
    '    if (tags !== undefined && (!Array.isArray(tags) || tags.length > 20 || new Set(tags).size !== tags.length ||',
    '        tags.some((value) => typeof value !== "string" || !value.trim() || value.length > 80 || /\\p{Cc}/u.test(value)))) {',
    '        throw invalid();',
    '    }',
    '    if (dateBasis !== undefined && !["created", "modified", "created_or_modified"].includes(dateBasis)) throw invalid();',
    '    return { ...validated, folderId, clientCode, mimeType, tags, dateBasis };',
    '}',
    '',
  ].join('\n');
  let patched = replaceOne(live, 'const common_1 = require("@nestjs/common");',
    [
      'exports.isVaultCatalogJsonFile = isVaultCatalogJsonFile;',
      'exports.vaultCatalogFilenameRef = vaultCatalogFilenameRef;',
      cryptoImport.trim(),
      'const common_1 = require("@nestjs/common");',
    ].join('\n'));
  patched = replaceOne(patched, extraction, withCurrentScope + validator + extraction);
  const parseAnchor = '        const filters = shared_1.searchFiltersSchema.parse(input.filters ?? {});';
  patched = replaceOne(patched, parseAnchor,
    [
      '        const filters = input.catalogView === "vault"',
      '            ? parseVaultCatalogFilters(input.filters ?? {})',
      '            : shared_1.searchFiltersSchema.parse(input.filters ?? {});',
    ].join('\n'));
  for (const [start, end] of [
    ['        if (filters.folderId) {', '        if (filters.clientId) {'],
    ['        if (filters.clientCode) {', '        if (filters.documentType) {'],
    ['        if (filters.mimeType) {', '        if (filters.confidentialityLevel) {'],
  ]) {
    patched = replaceOne(patched, end, section(candidate, start, end) + end);
  }
  patched = replaceOne(patched, "AND matter_filter.matter_code ILIKE ? ESCAPE '\\\\'",
    "AND ${input.catalogView === 'vault' ? \"coalesce(nullif(matter_filter.metadata_json ->> 'lawosMatterCode', ''), matter_filter.matter_code)\" : 'matter_filter.matter_code'} ILIKE ? ESCAPE '\\\\'");
  const endDate = '        const state = { params: [] };';
  patched = replaceSection(patched, '        if (filters.dateFrom) {', endDate,
    section(candidate, "        if (filters.dateBasis === 'created_or_modified' && filters.dateFrom && filters.dateTo) {", endDate));
  const dateHelpers = candidate.slice(position(candidate, 'function dateBoundaryFilter('));
  return patched + dateHelpers;
}

function patchQuery(live, candidate) {
  const chunkAnchor = 'function chunkKeywordMatchSql(';
  const nameMatch = section(candidate, 'function vaultCatalogNameMatchSql(', chunkAnchor);
  const titleProjection = [
    'function catalogTitleSql(input) {',
    '    return input.catalogView === "vault"',
    '        ? "COALESCE((SELECT catalog_title.amic_os_filename FROM documents catalog_title" +',
    '            " WHERE catalog_title.tenant_id = idx.tenant_id AND catalog_title.document_id = idx.document_id), idx.title)"',
    '        : "idx.title";',
    '}',
    '',
  ].join('\n');
  let patched = replaceOne(live, chunkAnchor, nameMatch + titleProjection + chunkAnchor);
  for (const [start, end] of [
    ['    build(input, scope) {', '    buildClauseKeyword(input, scope) {'],
    ['    buildFacets(input, scope) {', '    buildVector('],
  ]) {
    const method = section(patched, start, end);
    const withMode = replaceOne(method, '        const filters = this.filterBuilder.build({ filters: input.filters, scope });',
      '        const filters = this.filterBuilder.build({ filters: input.filters, scope, catalogView: input.catalogView });');
    patched = replaceOne(patched, method, withMode);
  }
  const build = section(patched, '    build(input, scope) {', '    buildClauseKeyword(input, scope) {');
  let withNames = replaceOne(build, '            const matchSql = keywordRowMatchSql(target);',
    [
      '            const nameMatch = vaultCatalogNameMatchSql(input, params);',
      '            const matchSql = nameMatch ? "(" + keywordRowMatchSql(target) + " " + nameMatch + ")" : keywordRowMatchSql(target);',
    ].join('\n'));
  for (const indent of ['              ', '            ']) {
    const rowTitle = '\n' + indent + 'idx.title, m.matter_name, m.matter_code, c.name AS client_name,';
    withNames = replaceOne(withNames, rowTitle,
      '\n' + indent + "${catalogTitleSql(input)}${input.catalogView === 'vault' ? ' AS title' : ''}, m.matter_name, m.matter_code, c.name AS client_name,");
  }
  patched = replaceOne(patched, build, withNames);
  const facets = section(patched, '    filteredRowsCte(input, whereSql, params) {', '    vectorCandidateCte(');
  const facetAnchor = [
    "            ${emailTargetFilterSql(input)}",
    '        )',
    '      `;',
    '        }',
    '        params.push(input.query);',
  ].join('\n');
  const facetNames = replaceOne(facets, facetAnchor,
    facetAnchor.replace('        params.push(input.query);',
      [
        '        const nameMatch = vaultCatalogNameMatchSql(input, params);',
        '        const facetMatch = keywordFacetMatchSql(lexicalTargetFor(input));',
        '        const matchSql = nameMatch ? "(" + facetMatch + " " + nameMatch + ")" : facetMatch;',
        '        params.push(input.query);',
      ].join('\n')));
  return replaceOne(patched, facets, replaceOne(facetNames,
    "          AND ${keywordFacetMatchSql(lexicalTargetFor(input))}",
    "          AND ${matchSql}"));
}

function patchService(live) {
  const importAnchor = 'const search_query_builder_1 = require("./query/search-query.builder");';
  const service = replaceOne(live, importAnchor,
    'const search_filter_builder_1 = require("./query/search-filter.builder");\n' + importAnchor);
  const search = section(service, '    async search(ctx, input) {', '    async searchAuthorities(');
  let scoped = replaceOne(search, '        return this.auditService.transaction(ctx.tenantId, async (client) => {',
    [
      '        const scope = input.catalogView === "vault"',
      '            ? { ...scopeDecision.scope, sql: "(" + scopeDecision.scope.sql + ") AND (" + search_filter_builder_1.vaultCatalogNonJsonSql + ")" }',
      '            : scopeDecision.scope;',
      '        return this.auditService.transaction(ctx.tenantId, async (client) => {',
    ].join('\n'));
  for (const [method, end] of [
    ['build', ')'], ['buildVector', ', queryVector, mode)'],
    ['buildFacets', ')'], ['buildVectorFacets', ', queryVector, mode)'],
  ]) {
    scoped = replaceOne(scoped, 'this.queryBuilder.' + method + '(input, scopeDecision.scope' + end,
      'this.queryBuilder.' + method + '(input, scope' + end);
  }
  return replaceOne(replaceOne(service, search, scoped),
    '        const total = rows.length >= boundedSearchTotalScanLimit ? cappedSearchTotal : offset + rows.length;',
    '        const total = input.catalogView !== "vault" && rows.length >= boundedSearchTotalScanLimit\n' +
    '            ? cappedSearchTotal : offset + rows.length;');
}

export function patchSearch(live, candidate) {
  return new Map([
    [filterPath, patchFilter(verifiedLive(live, filterPath), compiledCandidate(candidate, filterPath))],
    [queryPath, patchQuery(verifiedLive(live, queryPath), compiledCandidate(candidate, queryPath))],
    [servicePath, patchService(verifiedLive(live, servicePath))],
  ]);
}
