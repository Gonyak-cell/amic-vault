import { createHash } from 'node:crypto';
import { Inject, Injectable } from '@nestjs/common';
import type { SearchMode, SearchQueryDto, SearchSort, SearchTarget } from '@amic-vault/shared';
import {
  SearchFilterBuilder,
  searchConfidentialityLevelSql,
  searchExtractionStatusSql,
  searchLegalHoldSql,
  searchPrivilegeStatusSql,
  searchRecordsStatusSql,
  vaultCatalogFilenameRef,
  type SearchSqlFragment,
  type SearchSqlValue,
} from './search-filter.builder';
import { searchEmbeddingModelRoute } from '../index/search-index.repository';
import { SnippetBuilder } from './snippet-builder';

export interface BuiltSearchQuery {
  sql: string;
  params: SearchSqlValue[];
}

type VectorSearchMode = Extract<SearchMode, 'semantic' | 'hybrid'>;
type LexicalSearchTarget = Exclude<SearchTarget, 'email' | 'clause' | 'authority'>;
export type CatalogSearchQuery = SearchQueryDto & { catalogView?: 'vault' };
const boundedSearchTotalLimit = 101;

function targetFor(input: SearchQueryDto): SearchTarget {
  return input.target ?? 'all';
}

function lexicalTargetFor(input: SearchQueryDto): LexicalSearchTarget {
  const target = targetFor(input) as string;
  return target === 'email' || target === 'clause' || target === 'authority'
    ? 'all'
    : (target as LexicalSearchTarget);
}

function emailTargetFilterSql(input: SearchQueryDto): string {
  return (targetFor(input) as string) === 'email'
    ? "\n            AND idx.document_type = 'email'"
    : '';
}

function emailAddressHash(query: string | undefined): string | null {
  const address = query?.trim().toLowerCase() ?? '';
  if (!/^[^\s@<>;,]+@[a-z0-9.-]+$/u.test(address) || address.length > 320) return null;
  return createHash('sha256').update('email-address').update('\0').update(address).digest('hex');
}

function emailHeaderMatchParams(input: SearchQueryDto, params: SearchSqlValue[]): string {
  if (targetFor(input) !== 'email') return '';
  const addressHash = emailAddressHash(input.query);
  if (addressHash) params.push(addressHash);
  return emailHeaderMatchSql(addressHash ? `$${params.length}` : null);
}

function emailHeaderMatchSql(hashParam: string | null): string {
  return `EXISTS (
    SELECT 1
    FROM email_matter_filings filing_search
    JOIN email_messages message_search
      ON message_search.tenant_id = filing_search.tenant_id
      AND message_search.email_id = filing_search.email_id
    WHERE filing_search.tenant_id = idx.tenant_id
      AND filing_search.matter_id = idx.matter_id
      AND filing_search.body_document_id = idx.document_id
      AND (
        ${normalizedFieldMatchSql('message_search.subject')}
        ${hashParam ? `OR EXISTS (
          SELECT 1 FROM email_participants participant_search
          WHERE participant_search.tenant_id = message_search.tenant_id
            AND participant_search.email_id = message_search.email_id
            AND participant_search.role IN ('from', 'to')
            AND participant_search.address_hash = ${hashParam}
        )` : ''}
      )
  )`;
}

function isClauseTarget(input: SearchQueryDto): boolean {
  return targetFor(input) === 'clause';
}

function sortFor(input: SearchQueryDto): SearchSort {
  return input.sortBy ?? 'relevance';
}

function normalizedFieldMatchSql(fieldSql: string): string {
  return `(
    tsq.normalized_query <> ''
    AND amic_korean_search_normalize(${fieldSql}) LIKE ('%' || tsq.normalized_query || '%')
    AND (
      char_length(tsq.normalized_query) > 2
      OR tsq.normalized_query !~ '^[가-힣]+$'
      OR ${fieldSql} ~ ('(^|[^가-힣])' || tsq.normalized_query || '([^가-힣]|$)')
    )
  )`;
}

function titleKeywordMatchSql(): string {
  return `(idx.title_tsv @@ tsq.query OR ${normalizedFieldMatchSql('idx.title')})`;
}

function vaultCatalogNameMatchSql(input: CatalogSearchQuery, params: SearchSqlValue[]): string {
  const target = targetFor(input);
  if (input.catalogView !== 'vault' || !input.query || (target !== 'all' && target !== 'title')) return '';
  params.push(vaultCatalogFilenameRef(input.query));
  const referenceParam = `$${params.length}`;
  return `OR EXISTS (
    SELECT 1 FROM documents name_document
    JOIN document_versions name_version
      ON name_version.tenant_id = name_document.tenant_id
     AND name_version.document_id = name_document.document_id
     AND name_version.version_id = idx.version_id
    JOIN file_objects name_file
      ON name_file.tenant_id = name_version.tenant_id
     AND name_file.file_object_id = name_version.file_object_id
    WHERE name_document.tenant_id = idx.tenant_id
      AND name_document.document_id = idx.document_id
      AND (${normalizedFieldMatchSql('name_document.amic_os_filename')}
        OR ${normalizedFieldMatchSql('name_document.title')}
        OR ${normalizedFieldMatchSql('name_file.original_filename')})
  ) OR EXISTS (
    SELECT 1 FROM audit_events name_history
    WHERE name_history.tenant_id = idx.tenant_id
      AND name_history.target_type = 'document'
      AND name_history.target_id = idx.document_id
      AND name_history.action = 'DOCUMENT_METADATA_CHANGED'
      AND name_history.result = 'success'
      AND name_history.metadata_json ->> 'reason_code' = 'amic_os_catalog_rename'
      AND name_history.metadata_json ->> 'before_ref' = ${referenceParam}
  )`;
}

function chunkKeywordMatchSql(fieldSql = 'chunk.chunk_text'): string {
  return `(to_tsvector('simple', ${fieldSql}) @@ tsq.query OR ${normalizedFieldMatchSql(fieldSql)})`;
}

function clauseKeywordMatchSql(): string {
  return `(clause_chunk.chunk_search_tsv @@ tsq.query OR ${normalizedFieldMatchSql('clause_chunk.chunk_text')})`;
}

function keywordRowMatchSql(target: LexicalSearchTarget): string {
  if (target === 'title') return titleKeywordMatchSql();
  if (target === 'body') return 'body_hit.chunk_id IS NOT NULL';
  return `(${titleKeywordMatchSql()} OR body_hit.chunk_id IS NOT NULL)`;
}

function keywordChunkHitJoinSql(target: LexicalSearchTarget): string {
  if (target === 'title') return '';
  const chunkScoreSql = chunkKeywordScoreSql('chunk.chunk_text');
  return `
          LEFT JOIN LATERAL (
            SELECT chunk.chunk_id, chunk.chunk_text, ${chunkScoreSql} AS score
            FROM document_chunks chunk
            WHERE chunk.tenant_id = idx.tenant_id
              AND chunk.version_id = idx.version_id
              AND chunk.chunk_kind = 'child'
              AND chunk.stale = false
              AND ${chunkKeywordMatchSql('chunk.chunk_text')}
            ORDER BY score DESC, chunk.chunk_ordinal ASC
            LIMIT 1
          ) body_hit ON true`;
}

function keywordFacetMatchSql(target: LexicalSearchTarget): string {
  const chunkExists = `EXISTS (
    SELECT 1
    FROM document_chunks chunk
    WHERE chunk.tenant_id = idx.tenant_id
      AND chunk.version_id = idx.version_id
      AND chunk.chunk_kind = 'child'
      AND chunk.stale = false
      AND ${chunkKeywordMatchSql('chunk.chunk_text')}
  )`;
  if (target === 'title') return titleKeywordMatchSql();
  if (target === 'body') return chunkExists;
  return `(${titleKeywordMatchSql()} OR ${chunkExists})`;
}

function keywordSnippetSourceSql(target: LexicalSearchTarget): string {
  if (target === 'title') return 'idx.title';
  if (target === 'body') return 'body_hit.chunk_text';
  return 'COALESCE(body_hit.chunk_text, idx.title)';
}

function titleKeywordScoreSql(): string {
  const normalizedBoostSql = `CASE WHEN ${normalizedFieldMatchSql('idx.title')} THEN 0.05 ELSE 0 END`;
  return `(ts_rank_cd(setweight(idx.title_tsv, 'A'), tsq.query)::float8 + ${normalizedBoostSql})`;
}

function chunkKeywordScoreSql(fieldSql = 'chunk.chunk_text'): string {
  const normalizedBoostSql = `CASE WHEN ${normalizedFieldMatchSql(fieldSql)} THEN 0.05 ELSE 0 END`;
  return `(ts_rank_cd(setweight(to_tsvector('simple', ${fieldSql}), 'B'), tsq.query)::float8 + ${normalizedBoostSql})`;
}

function clauseKeywordScoreSql(): string {
  const normalizedBoostSql = `CASE WHEN ${normalizedFieldMatchSql('clause_chunk.chunk_text')} THEN 0.05 ELSE 0 END`;
  return `(ts_rank_cd(setweight(clause_chunk.chunk_search_tsv, 'B'), tsq.query)::float8 + ${normalizedBoostSql})`;
}

function keywordScoreSql(target: LexicalSearchTarget): string {
  if (target === 'title') return titleKeywordScoreSql();
  if (target === 'body') return 'COALESCE(body_hit.score, 0::float8)';
  return `GREATEST(${titleKeywordScoreSql()}, COALESCE(body_hit.score, 0::float8))`;
}

function chunkScopedKeywordMatchSql(target: LexicalSearchTarget): string {
  if (target === 'title') return titleKeywordMatchSql();
  if (target === 'body') return chunkKeywordMatchSql('chunk.chunk_text');
  return `(${titleKeywordMatchSql()} OR ${chunkKeywordMatchSql('chunk.chunk_text')})`;
}

function chunkScopedKeywordScoreSql(target: LexicalSearchTarget): string {
  if (target === 'title') return titleKeywordScoreSql();
  if (target === 'body') return chunkKeywordScoreSql('chunk.chunk_text');
  return `GREATEST(${titleKeywordScoreSql()}, ${chunkKeywordScoreSql('chunk.chunk_text')})`;
}

function matchedOrderBySql(sortBy: SearchSort, hasQuery: boolean): string {
  if (sortBy === 'updated_asc') return 'updated_at ASC, version_id';
  if (sortBy === 'updated_desc') return 'updated_at DESC, version_id';
  if (sortBy === 'title_asc') return 'lower(title) ASC, updated_at DESC, version_id';
  if (sortBy === 'matter_asc') {
    return "lower(coalesce(matter_code, matter_name, '')) ASC, updated_at DESC, version_id";
  }
  if (sortBy === 'type_asc') return 'document_type ASC, updated_at DESC, version_id';
  return hasQuery ? 'score DESC, updated_at DESC, version_id' : 'updated_at DESC, version_id';
}

@Injectable()
export class SearchQueryBuilder {
  constructor(
    @Inject(SearchFilterBuilder)
    private readonly filterBuilder: SearchFilterBuilder,
    @Inject(SnippetBuilder)
    private readonly snippetBuilder: SnippetBuilder,
  ) {}

  build(input: CatalogSearchQuery, scope: SearchSqlFragment): BuiltSearchQuery {
    const filters = this.filterBuilder.build({ filters: input.filters, scope });
    const params = [...filters.params];
    const pageSize = input.pageSize;
    const offset = (input.page - 1) * pageSize;

    if (input.query) {
      if (isClauseTarget(input)) return this.buildClauseKeyword(input, scope);
      const target = lexicalTargetFor(input);
      const emailMatch = emailHeaderMatchParams(input, params);
      const nameMatch = vaultCatalogNameMatchSql(input, params);
      const matchSql = emailMatch || nameMatch
        ? `(${keywordRowMatchSql(target)}${emailMatch ? ` OR ${emailMatch}` : ''}${nameMatch ? ` ${nameMatch}` : ''})`
        : keywordRowMatchSql(target);
      params.push(input.query);
      const queryParam = `$${params.length}`;
      params.push(boundedSearchTotalLimit);
      const limitParam = `$${params.length}`;
      params.push(offset);
      const offsetParam = `$${params.length}`;
      const headlineSql = this.snippetBuilder.headlineSql(
        keywordSnippetSourceSql(target),
        'tsq.query',
      );
      const scoreSql = keywordScoreSql(target);
      const orderSql = matchedOrderBySql(sortFor(input), true);

      return {
        sql: `
          WITH tsq AS (
            SELECT
              websearch_to_tsquery('simple', ${queryParam}) AS query,
              amic_korean_search_normalize(${queryParam}) AS normalized_query
          ),
          matched AS (
            SELECT idx.document_id, idx.version_id, idx.matter_id, idx.client_id,
              idx.title, m.matter_name, m.matter_code, c.name AS client_name,
              idx.author_user_id, author.name AS author_name,
              ${searchConfidentialityLevelSql} AS confidentiality_level,
              ${searchLegalHoldSql} AS legal_hold,
              ${searchPrivilegeStatusSql} AS privilege_status,
              idx.ai_allowed, idx.prev_version_id, idx.next_version_id,
              idx.document_type, ${searchExtractionStatusSql} AS extraction_status,
              idx.content_truncated, idx.version_status, idx.updated_at,
              ${scoreSql} AS score,
              ${headlineSql} AS raw_snippet
            FROM document_search_index idx
            CROSS JOIN tsq
            LEFT JOIN matters m
              ON m.tenant_id = idx.tenant_id
              AND m.matter_id = idx.matter_id
            LEFT JOIN clients c
              ON c.tenant_id = idx.tenant_id
              AND c.client_id = idx.client_id
            LEFT JOIN users author
              ON author.tenant_id = idx.tenant_id
              AND author.user_id = idx.author_user_id
            ${keywordChunkHitJoinSql(target)}
            ${filters.whereSql}
              ${emailTargetFilterSql(input)}
              AND ${matchSql}
          )
          SELECT matched.*
          FROM matched
          ORDER BY ${orderSql}
          LIMIT ${limitParam}
          OFFSET ${offsetParam}
        `,
        params,
      };
    }

    params.push(boundedSearchTotalLimit);
    const limitParam = `$${params.length}`;
    params.push(offset);
    const offsetParam = `$${params.length}`;
    const orderSql = matchedOrderBySql(sortFor(input), false);

    return {
      sql: `
        WITH matched AS (
          SELECT idx.document_id, idx.version_id, idx.matter_id, idx.client_id,
            idx.title, m.matter_name, m.matter_code, c.name AS client_name,
            idx.author_user_id, author.name AS author_name,
            ${searchConfidentialityLevelSql} AS confidentiality_level,
            ${searchLegalHoldSql} AS legal_hold,
            ${searchPrivilegeStatusSql} AS privilege_status,
            idx.ai_allowed, idx.prev_version_id, idx.next_version_id,
            idx.document_type, ${searchExtractionStatusSql} AS extraction_status,
            idx.content_truncated, idx.version_status, idx.updated_at,
            0::float8 AS score,
            left(COALESCE(NULLIF(idx.content_text, ''), idx.title), 200) AS raw_snippet
          FROM document_search_index idx
          LEFT JOIN matters m
            ON m.tenant_id = idx.tenant_id
            AND m.matter_id = idx.matter_id
          LEFT JOIN clients c
            ON c.tenant_id = idx.tenant_id
            AND c.client_id = idx.client_id
          LEFT JOIN users author
            ON author.tenant_id = idx.tenant_id
            AND author.user_id = idx.author_user_id
          ${filters.whereSql}
            ${emailTargetFilterSql(input)}
        )
        SELECT matched.*
        FROM matched
        ORDER BY ${orderSql}
        LIMIT ${limitParam}
        OFFSET ${offsetParam}
      `,
      params,
    };
  }

  private buildClauseKeyword(input: SearchQueryDto, scope: SearchSqlFragment): BuiltSearchQuery {
    const filters = this.filterBuilder.build({ filters: input.filters, scope });
    const params = [...filters.params];
    const pageSize = input.pageSize;
    const offset = (input.page - 1) * pageSize;
    params.push(input.query ?? '');
    const queryParam = `$${params.length}`;
    params.push(boundedSearchTotalLimit);
    const limitParam = `$${params.length}`;
    params.push(offset);
    const offsetParam = `$${params.length}`;
    const headlineSql = this.snippetBuilder.headlineSql('clause_chunk.chunk_text', 'tsq.query');
    const scoreSql = clauseKeywordScoreSql();

    return {
      sql: `
          WITH tsq AS (
            SELECT
              websearch_to_tsquery('simple', ${queryParam}) AS query,
              amic_korean_search_normalize(${queryParam}) AS normalized_query
          ),
          matched AS (
            SELECT idx.document_id, idx.version_id, idx.matter_id, idx.client_id,
              idx.title, m.matter_name, m.matter_code, c.name AS client_name,
              idx.author_user_id, author.name AS author_name,
              ${searchConfidentialityLevelSql} AS confidentiality_level,
              ${searchLegalHoldSql} AS legal_hold,
              ${searchPrivilegeStatusSql} AS privilege_status,
              idx.ai_allowed, idx.prev_version_id, idx.next_version_id,
              idx.document_type, ${searchExtractionStatusSql} AS extraction_status,
              idx.content_truncated, idx.version_status, idx.updated_at,
              ${scoreSql} AS score,
              ${headlineSql} AS raw_snippet,
              'clause'::text AS result_kind,
              clause.clause_id,
              clause.clause_kind,
              clause.clause_number,
              clause.start_offset
            FROM document_search_index idx
            CROSS JOIN tsq
            JOIN contract_clause_chunks clause_chunk
              ON clause_chunk.tenant_id = idx.tenant_id
              AND clause_chunk.version_id = idx.version_id
              AND clause_chunk.stale = false
            JOIN contract_clauses clause
              ON clause.tenant_id = clause_chunk.tenant_id
              AND clause.clause_id = clause_chunk.clause_id
              AND clause.stale = false
            LEFT JOIN matters m
              ON m.tenant_id = idx.tenant_id
              AND m.matter_id = idx.matter_id
            LEFT JOIN clients c
              ON c.tenant_id = idx.tenant_id
              AND c.client_id = idx.client_id
            LEFT JOIN users author
              ON author.tenant_id = idx.tenant_id
              AND author.user_id = idx.author_user_id
            ${filters.whereSql}
              AND NULLIF(clause_chunk.chunk_text, '') IS NOT NULL
              AND ${clauseKeywordMatchSql()}
          )
        SELECT matched.*
        FROM matched
        ORDER BY ${matchedOrderBySql(sortFor(input), true)}, start_offset ASC, clause_id
        LIMIT ${limitParam}
        OFFSET ${offsetParam}
      `,
      params,
    };
  }

  buildFacets(input: CatalogSearchQuery, scope: SearchSqlFragment): BuiltSearchQuery {
    const filters = this.filterBuilder.build({ filters: input.filters, scope });
    const params = [...filters.params];
    const withSql = this.filteredRowsCte(input, filters.whereSql, params);

    return {
      sql: `
        ${withSql}
        SELECT jsonb_build_object(
          'clients', COALESCE((
            SELECT jsonb_agg(
              jsonb_build_object(
                'value', client_id::text,
                'label', client_name,
                'count', row_count,
                'canViewSensitiveRef', false
              )
              ORDER BY row_count DESC, client_name, client_id::text
            )
            FROM (
              SELECT filtered.client_id, nullif(max(c.name), '') AS client_name,
                count(*)::int AS row_count
              FROM filtered
              LEFT JOIN clients c
                ON c.tenant_id = filtered.tenant_id
                AND c.client_id = filtered.client_id
              GROUP BY filtered.client_id
            ) client_counts
          ), '[]'::jsonb),
          'matters', COALESCE((
            SELECT jsonb_agg(
              jsonb_build_object(
                'value', matter_id::text,
                'label', safe_label,
                'count', row_count,
                'canViewSensitiveRef', false
              )
              ORDER BY row_count DESC, safe_label, matter_id::text
            )
            FROM (
              SELECT
                filtered.matter_id,
                nullif(
                  max(concat_ws(' · ', nullif(m.matter_code, ''), nullif(m.matter_name, ''))),
                  ''
                ) AS safe_label,
                count(*)::int AS row_count
              FROM filtered
              LEFT JOIN matters m
                ON m.tenant_id = filtered.tenant_id
                AND m.matter_id = filtered.matter_id
              GROUP BY filtered.matter_id
            ) matter_counts
          ), '[]'::jsonb),
          'documentTypes', COALESCE((
            SELECT jsonb_agg(jsonb_build_object('value', document_type, 'count', row_count) ORDER BY row_count DESC, document_type)
            FROM (
              SELECT document_type, count(*)::int AS row_count
              FROM filtered
              GROUP BY document_type
            ) document_type_counts
          ), '[]'::jsonb),
          'emailSenderDomains', COALESCE((
            SELECT jsonb_agg(jsonb_build_object('value', domain_ref, 'count', row_count) ORDER BY row_count DESC, domain_ref)
            FROM (
              SELECT ep.domain_ref, count(DISTINCT filtered.document_id)::int AS row_count
              FROM filtered
              JOIN email_matter_filings emf
                ON emf.tenant_id = filtered.tenant_id
                AND emf.body_document_id = filtered.document_id
              JOIN email_participants ep
                ON ep.tenant_id = emf.tenant_id
                AND ep.email_id = emf.email_id
                AND ep.role = 'from'
              WHERE ep.domain_ref IS NOT NULL
              GROUP BY ep.domain_ref
            ) email_sender_domain_counts
          ), '[]'::jsonb),
          'emailRecipientDomains', COALESCE((
            SELECT jsonb_agg(jsonb_build_object('value', domain_ref, 'count', row_count) ORDER BY row_count DESC, domain_ref)
            FROM (
              SELECT ep.domain_ref, count(DISTINCT filtered.document_id)::int AS row_count
              FROM filtered
              JOIN email_matter_filings emf
                ON emf.tenant_id = filtered.tenant_id
                AND emf.body_document_id = filtered.document_id
              JOIN email_participants ep
                ON ep.tenant_id = emf.tenant_id
                AND ep.email_id = emf.email_id
                AND ep.role IN ('to', 'cc')
              WHERE ep.domain_ref IS NOT NULL
              GROUP BY ep.domain_ref
            ) email_recipient_domain_counts
          ), '[]'::jsonb),
          'confidentialityLevels', COALESCE((
            SELECT jsonb_agg(jsonb_build_object('value', confidentiality_level, 'count', row_count) ORDER BY row_count DESC, confidentiality_level)
            FROM (
              SELECT confidentiality_level, count(*)::int AS row_count
              FROM filtered
              WHERE confidentiality_level IS NOT NULL
              GROUP BY confidentiality_level
            ) confidentiality_level_counts
          ), '[]'::jsonb),
          'extractionStatuses', COALESCE((
            SELECT jsonb_agg(jsonb_build_object('value', extraction_status, 'count', row_count) ORDER BY row_count DESC, extraction_status)
            FROM (
              SELECT extraction_status, count(*)::int AS row_count
              FROM filtered
              GROUP BY extraction_status
            ) extraction_status_counts
          ), '[]'::jsonb),
          'ocrConfidence', COALESCE((
            SELECT jsonb_agg(jsonb_build_object('value', 'ocr_low_confidence', 'count', row_count))
            FROM (
              SELECT count(*)::int AS row_count
              FROM filtered
              WHERE ocr_low_confidence = true
            ) ocr_confidence_counts
            WHERE row_count > 0
          ), '[]'::jsonb),
          'legalHolds', COALESCE((
            SELECT jsonb_agg(jsonb_build_object('value', legal_hold, 'count', row_count) ORDER BY row_count DESC, legal_hold)
            FROM (
              SELECT legal_hold, count(*)::int AS row_count
              FROM filtered
              GROUP BY legal_hold
            ) legal_hold_counts
          ), '[]'::jsonb),
          'privilegeStatuses', COALESCE((
            SELECT jsonb_agg(jsonb_build_object('value', privilege_status, 'count', row_count) ORDER BY row_count DESC, privilege_status)
            FROM (
              SELECT privilege_status, count(*)::int AS row_count
              FROM filtered
              WHERE privilege_status IS NOT NULL
              GROUP BY privilege_status
            ) privilege_status_counts
          ), '[]'::jsonb),
          'recordsStatuses', COALESCE((
            SELECT jsonb_agg(jsonb_build_object('value', records_status, 'count', row_count) ORDER BY row_count DESC, records_status)
            FROM (
              SELECT records_status, count(*)::int AS row_count
              FROM filtered
              GROUP BY records_status
            ) records_status_counts
          ), '[]'::jsonb),
          'versionStatuses', COALESCE((
            SELECT jsonb_agg(jsonb_build_object('value', version_status, 'count', row_count) ORDER BY row_count DESC, version_status)
            FROM (
              SELECT version_status, count(*)::int AS row_count
              FROM filtered
              GROUP BY version_status
            ) version_status_counts
          ), '[]'::jsonb),
          'dateRanges', jsonb_build_array(
            jsonb_build_object(
              'value', 'last_7_days',
              'label', 'Last 7 days',
              'count', (SELECT count(*)::int FROM filtered WHERE updated_at >= now() - interval '7 days')
            ),
            jsonb_build_object(
              'value', 'last_30_days',
              'label', 'Last 30 days',
              'count', (SELECT count(*)::int FROM filtered WHERE updated_at >= now() - interval '30 days')
            ),
            jsonb_build_object(
              'value', 'older',
              'label', 'Older',
              'count', (SELECT count(*)::int FROM filtered WHERE updated_at < now() - interval '30 days')
            )
          )
        ) AS facets
      `,
      params,
    };
  }

  buildVector(
    input: SearchQueryDto,
    scope: SearchSqlFragment,
    queryVector: string,
    mode: VectorSearchMode,
  ): BuiltSearchQuery {
    const params: SearchSqlValue[] = [];
    const cteSql = this.vectorCandidateCte(input, scope, queryVector, mode, params);
    const pageSize = input.pageSize;
    const offset = (input.page - 1) * pageSize;
    params.push(boundedSearchTotalLimit);
    const limitParam = `$${params.length}`;
    params.push(offset);
    const offsetParam = `$${params.length}`;

    return {
      sql: `
        ${cteSql}
        SELECT best.document_id, best.version_id, best.matter_id, best.client_id,
          best.title, m.matter_name, m.matter_code, c.name AS client_name,
          best.author_user_id, author.name AS author_name,
          best.confidentiality_level, best.legal_hold, best.privilege_status,
          best.ai_allowed, best.prev_version_id, best.next_version_id,
          best.document_type, best.extraction_status, best.content_truncated,
          best.version_status, best.updated_at,
          score::float8 AS score,
          left(chunk_text, 200) AS raw_snippet
        FROM best
        LEFT JOIN matters m
          ON m.tenant_id = best.tenant_id
          AND m.matter_id = best.matter_id
        LEFT JOIN clients c
          ON c.tenant_id = best.tenant_id
          AND c.client_id = best.client_id
        LEFT JOIN users author
          ON author.tenant_id = best.tenant_id
          AND author.user_id = best.author_user_id
        ORDER BY score DESC, updated_at DESC, version_id
        LIMIT ${limitParam}
        OFFSET ${offsetParam}
      `,
      params,
    };
  }

  buildVectorFacets(
    input: SearchQueryDto,
    scope: SearchSqlFragment,
    queryVector: string,
    mode: VectorSearchMode,
  ): BuiltSearchQuery {
    const params: SearchSqlValue[] = [];
    const cteSql = this.vectorCandidateCte(input, scope, queryVector, mode, params);

    return {
      sql: `
        ${cteSql},
        filtered AS (
          SELECT tenant_id, document_id, client_id, matter_id, document_type, confidentiality_level,
            extraction_status, ocr_low_confidence, legal_hold, privilege_status, records_status,
            version_status, updated_at
          FROM best
        )
        SELECT jsonb_build_object(
          'clients', COALESCE((
            SELECT jsonb_agg(
              jsonb_build_object(
                'value', client_id::text,
                'label', client_name,
                'count', row_count,
                'canViewSensitiveRef', false
              )
              ORDER BY row_count DESC, client_name, client_id::text
            )
            FROM (
              SELECT filtered.client_id, nullif(max(c.name), '') AS client_name,
                count(*)::int AS row_count
              FROM filtered
              LEFT JOIN clients c
                ON c.tenant_id = filtered.tenant_id
                AND c.client_id = filtered.client_id
              GROUP BY filtered.client_id
            ) client_counts
          ), '[]'::jsonb),
          'matters', COALESCE((
            SELECT jsonb_agg(
              jsonb_build_object(
                'value', matter_id::text,
                'label', safe_label,
                'count', row_count,
                'canViewSensitiveRef', false
              )
              ORDER BY row_count DESC, safe_label, matter_id::text
            )
            FROM (
              SELECT
                filtered.matter_id,
                nullif(
                  max(concat_ws(' · ', nullif(m.matter_code, ''), nullif(m.matter_name, ''))),
                  ''
                ) AS safe_label,
                count(*)::int AS row_count
              FROM filtered
              LEFT JOIN matters m
                ON m.tenant_id = filtered.tenant_id
                AND m.matter_id = filtered.matter_id
              GROUP BY filtered.matter_id
            ) matter_counts
          ), '[]'::jsonb),
          'documentTypes', COALESCE((
            SELECT jsonb_agg(jsonb_build_object('value', document_type, 'count', row_count) ORDER BY row_count DESC, document_type)
            FROM (
              SELECT document_type, count(*)::int AS row_count
              FROM filtered
              GROUP BY document_type
            ) document_type_counts
          ), '[]'::jsonb),
          'emailSenderDomains', COALESCE((
            SELECT jsonb_agg(jsonb_build_object('value', domain_ref, 'count', row_count) ORDER BY row_count DESC, domain_ref)
            FROM (
              SELECT ep.domain_ref, count(DISTINCT filtered.document_id)::int AS row_count
              FROM filtered
              JOIN email_matter_filings emf
                ON emf.tenant_id = filtered.tenant_id
                AND emf.body_document_id = filtered.document_id
              JOIN email_participants ep
                ON ep.tenant_id = emf.tenant_id
                AND ep.email_id = emf.email_id
                AND ep.role = 'from'
              WHERE ep.domain_ref IS NOT NULL
              GROUP BY ep.domain_ref
            ) email_sender_domain_counts
          ), '[]'::jsonb),
          'emailRecipientDomains', COALESCE((
            SELECT jsonb_agg(jsonb_build_object('value', domain_ref, 'count', row_count) ORDER BY row_count DESC, domain_ref)
            FROM (
              SELECT ep.domain_ref, count(DISTINCT filtered.document_id)::int AS row_count
              FROM filtered
              JOIN email_matter_filings emf
                ON emf.tenant_id = filtered.tenant_id
                AND emf.body_document_id = filtered.document_id
              JOIN email_participants ep
                ON ep.tenant_id = emf.tenant_id
                AND ep.email_id = emf.email_id
                AND ep.role IN ('to', 'cc')
              WHERE ep.domain_ref IS NOT NULL
              GROUP BY ep.domain_ref
            ) email_recipient_domain_counts
          ), '[]'::jsonb),
          'confidentialityLevels', COALESCE((
            SELECT jsonb_agg(jsonb_build_object('value', confidentiality_level, 'count', row_count) ORDER BY row_count DESC, confidentiality_level)
            FROM (
              SELECT confidentiality_level, count(*)::int AS row_count
              FROM filtered
              WHERE confidentiality_level IS NOT NULL
              GROUP BY confidentiality_level
            ) confidentiality_level_counts
          ), '[]'::jsonb),
          'extractionStatuses', COALESCE((
            SELECT jsonb_agg(jsonb_build_object('value', extraction_status, 'count', row_count) ORDER BY row_count DESC, extraction_status)
            FROM (
              SELECT extraction_status, count(*)::int AS row_count
              FROM filtered
              GROUP BY extraction_status
            ) extraction_status_counts
          ), '[]'::jsonb),
          'ocrConfidence', COALESCE((
            SELECT jsonb_agg(jsonb_build_object('value', 'ocr_low_confidence', 'count', row_count))
            FROM (
              SELECT count(*)::int AS row_count
              FROM filtered
              WHERE ocr_low_confidence = true
            ) ocr_confidence_counts
            WHERE row_count > 0
          ), '[]'::jsonb),
          'legalHolds', COALESCE((
            SELECT jsonb_agg(jsonb_build_object('value', legal_hold, 'count', row_count) ORDER BY row_count DESC, legal_hold)
            FROM (
              SELECT legal_hold, count(*)::int AS row_count
              FROM filtered
              GROUP BY legal_hold
            ) legal_hold_counts
          ), '[]'::jsonb),
          'privilegeStatuses', COALESCE((
            SELECT jsonb_agg(jsonb_build_object('value', privilege_status, 'count', row_count) ORDER BY row_count DESC, privilege_status)
            FROM (
              SELECT privilege_status, count(*)::int AS row_count
              FROM filtered
              WHERE privilege_status IS NOT NULL
              GROUP BY privilege_status
            ) privilege_status_counts
          ), '[]'::jsonb),
          'recordsStatuses', COALESCE((
            SELECT jsonb_agg(jsonb_build_object('value', records_status, 'count', row_count) ORDER BY row_count DESC, records_status)
            FROM (
              SELECT records_status, count(*)::int AS row_count
              FROM filtered
              GROUP BY records_status
            ) records_status_counts
          ), '[]'::jsonb),
          'versionStatuses', COALESCE((
            SELECT jsonb_agg(jsonb_build_object('value', version_status, 'count', row_count) ORDER BY row_count DESC, version_status)
            FROM (
              SELECT version_status, count(*)::int AS row_count
              FROM filtered
              GROUP BY version_status
            ) version_status_counts
          ), '[]'::jsonb),
          'dateRanges', jsonb_build_array(
            jsonb_build_object(
              'value', 'last_7_days',
              'label', 'Last 7 days',
              'count', (SELECT count(*)::int FROM filtered WHERE updated_at >= now() - interval '7 days')
            ),
            jsonb_build_object(
              'value', 'last_30_days',
              'label', 'Last 30 days',
              'count', (SELECT count(*)::int FROM filtered WHERE updated_at >= now() - interval '30 days')
            ),
            jsonb_build_object(
              'value', 'older',
              'label', 'Older',
              'count', (SELECT count(*)::int FROM filtered WHERE updated_at < now() - interval '30 days')
            )
          )
        ) AS facets
      `,
      params,
    };
  }

  buildVectorChunks(
    input: SearchQueryDto,
    scope: SearchSqlFragment,
    queryVector: string,
    mode: VectorSearchMode,
    limit: number,
  ): BuiltSearchQuery {
    const params: SearchSqlValue[] = [];
    const cteSql = this.vectorCandidateCte(input, scope, queryVector, mode, params);
    params.push(limit);
    const limitParam = `$${params.length}`;

    return {
      sql: `
        ${cteSql}
        SELECT document_id, version_id, matter_id, client_id, title, document_type,
          version_status, updated_at, chunk_id, parent_chunk_id, chunk_ordinal,
          token_count, chunk_text, text_hash, source_text_hash, score::float8 AS score
        FROM best
        ORDER BY score DESC, updated_at DESC, version_id, chunk_ordinal
        LIMIT ${limitParam}
      `,
      params,
    };
  }

  private filteredRowsCte(
    input: CatalogSearchQuery,
    whereSql: string,
    params: SearchSqlValue[],
  ): string {
    if (input.query && isClauseTarget(input)) {
      params.push(input.query);
      const queryParam = `$${params.length}`;
      return `
        WITH tsq AS (
          SELECT
            websearch_to_tsquery('simple', ${queryParam}) AS query,
            amic_korean_search_normalize(${queryParam}) AS normalized_query
        ),
        filtered AS (
          SELECT idx.tenant_id, idx.document_id, idx.client_id, idx.matter_id, idx.document_type,
            ${searchConfidentialityLevelSql} AS confidentiality_level,
            ${searchExtractionStatusSql} AS extraction_status,
            idx.ocr_low_confidence,
            ${searchLegalHoldSql} AS legal_hold,
            ${searchPrivilegeStatusSql} AS privilege_status,
            ${searchRecordsStatusSql} AS records_status,
            idx.version_status, idx.updated_at
          FROM document_search_index idx
          CROSS JOIN tsq
          JOIN contract_clause_chunks clause_chunk
            ON clause_chunk.tenant_id = idx.tenant_id
            AND clause_chunk.version_id = idx.version_id
            AND clause_chunk.stale = false
          JOIN contract_clauses clause
            ON clause.tenant_id = clause_chunk.tenant_id
            AND clause.clause_id = clause_chunk.clause_id
            AND clause.stale = false
          ${whereSql}
            AND NULLIF(clause_chunk.chunk_text, '') IS NOT NULL
            AND ${clauseKeywordMatchSql()}
        )
      `;
    }

    if (!input.query) {
      return `
        WITH filtered AS (
          SELECT idx.tenant_id, idx.document_id, idx.client_id, idx.matter_id, idx.document_type,
            ${searchConfidentialityLevelSql} AS confidentiality_level,
            ${searchExtractionStatusSql} AS extraction_status,
            idx.ocr_low_confidence,
            ${searchLegalHoldSql} AS legal_hold,
            ${searchPrivilegeStatusSql} AS privilege_status,
            ${searchRecordsStatusSql} AS records_status,
            idx.version_status, idx.updated_at
          FROM document_search_index idx
          ${whereSql}
            ${emailTargetFilterSql(input)}
        )
      `;
    }

    const emailMatch = emailHeaderMatchParams(input, params);
    const nameMatch = vaultCatalogNameMatchSql(input, params);
    params.push(input.query);
    const queryParam = `$${params.length}`;
    return `
      WITH tsq AS (
        SELECT
          websearch_to_tsquery('simple', ${queryParam}) AS query,
          amic_korean_search_normalize(${queryParam}) AS normalized_query
      ),
      filtered AS (
        SELECT idx.tenant_id, idx.document_id, idx.client_id, idx.matter_id, idx.document_type,
          ${searchConfidentialityLevelSql} AS confidentiality_level,
          ${searchExtractionStatusSql} AS extraction_status,
          idx.ocr_low_confidence,
          ${searchLegalHoldSql} AS legal_hold,
          ${searchPrivilegeStatusSql} AS privilege_status,
          ${searchRecordsStatusSql} AS records_status,
          idx.version_status, idx.updated_at
        FROM document_search_index idx
        CROSS JOIN tsq
        ${whereSql}
          ${emailTargetFilterSql(input)}
          AND (${keywordFacetMatchSql(lexicalTargetFor(input))}
            ${emailMatch ? `OR ${emailMatch}` : ''}${nameMatch ? ` ${nameMatch}` : ''})
      )
    `;
  }

  private vectorCandidateCte(
    input: SearchQueryDto,
    scope: SearchSqlFragment,
    queryVector: string,
    mode: VectorSearchMode,
    outputParams: SearchSqlValue[],
  ): string {
    if (!input.query) {
      throw new Error('semantic and hybrid search require query');
    }
    const filters = this.filterBuilder.build({ filters: input.filters, scope });
    outputParams.push(...filters.params);
    outputParams.push(queryVector);
    const vectorParam = `$${outputParams.length}`;
    const tsqSql =
      mode === 'hybrid'
        ? (() => {
            outputParams.push(input.query ?? '');
            return `tsq AS (
              SELECT
                websearch_to_tsquery('simple', $${outputParams.length}) AS query,
                amic_korean_search_normalize($${outputParams.length}) AS normalized_query
            ),`;
          })()
        : '';
    const joinTsqSql = mode === 'hybrid' ? 'CROSS JOIN tsq' : '';
    const target = lexicalTargetFor(input);
    const matchSql = chunkScopedKeywordMatchSql(target);
    const lexicalScoreSql = chunkScopedKeywordScoreSql(target);
    const keywordScoreExpression =
      mode === 'hybrid'
        ? `
          CASE
            WHEN ${matchSql} THEN
              ${lexicalScoreSql}
            ELSE 0::float8
          END
        `
        : '0::float8';
    const semanticScoreSql = `(1 - (emb.embedding <=> ${vectorParam}::vector))`;
    const scoreSql =
      mode === 'hybrid'
        ? `((${keywordScoreExpression}) * 0.55 + GREATEST(${semanticScoreSql}, 0) * 0.45)`
        : semanticScoreSql;

    return `
      WITH ${tsqSql}
      candidates AS (
        SELECT idx.tenant_id, idx.document_id, idx.version_id, idx.matter_id, idx.client_id,
          idx.title, idx.author_user_id, idx.ai_allowed, idx.prev_version_id,
          idx.next_version_id, idx.document_type,
          ${searchConfidentialityLevelSql} AS confidentiality_level,
          ${searchExtractionStatusSql} AS extraction_status,
          idx.content_truncated,
          idx.ocr_low_confidence,
          ${searchLegalHoldSql} AS legal_hold,
          ${searchPrivilegeStatusSql} AS privilege_status,
          ${searchRecordsStatusSql} AS records_status,
          idx.version_status, idx.updated_at,
          chunk.chunk_id, chunk.parent_chunk_id, chunk.chunk_ordinal,
          chunk.token_count, chunk.chunk_text, chunk.text_hash, chunk.source_text_hash,
          ${keywordScoreExpression} AS keyword_score,
          ${semanticScoreSql} AS semantic_score,
          ${scoreSql} AS score
        FROM document_search_index idx
        ${joinTsqSql}
        JOIN document_chunks chunk
          ON chunk.tenant_id = idx.tenant_id
          AND chunk.version_id = idx.version_id
          AND chunk.chunk_kind = 'child'
          AND chunk.stale = false
        JOIN document_chunk_embeddings emb
          ON emb.tenant_id = chunk.tenant_id
          AND emb.chunk_id = chunk.chunk_id
          AND emb.model_route = '${searchEmbeddingModelRoute}'
          AND emb.stale = false
        ${filters.whereSql}
          ${emailTargetFilterSql(input)}
      ),
      ranked AS (
        SELECT *,
          row_number() OVER (
            PARTITION BY version_id
            ORDER BY score DESC, updated_at DESC, chunk_ordinal ASC
          ) AS best_rank
        FROM candidates
      ),
      best AS (
        SELECT tenant_id, document_id, version_id, matter_id, client_id, title, document_type,
          author_user_id, ai_allowed, prev_version_id, next_version_id, confidentiality_level,
          extraction_status, content_truncated, ocr_low_confidence, legal_hold, privilege_status,
          records_status, version_status, updated_at, chunk_id, parent_chunk_id, chunk_ordinal,
          token_count, chunk_text, text_hash, source_text_hash, score
        FROM ranked
        WHERE best_rank = 1
      )
    `;
  }
}
