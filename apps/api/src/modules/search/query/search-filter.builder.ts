import { createHash } from 'node:crypto';
import { Injectable } from '@nestjs/common';
import {
  searchFiltersSchema,
  type SearchConfidentialityLevel,
  type SearchDateBasis,
  type SearchFiltersDto,
  type SearchLegalHold,
  type SearchOcrConfidence,
  type SearchPrivilegeStatus,
  type SearchRecordsStatus,
  type SearchVersionStatus,
} from '@amic-vault/shared';
import { promotedDocumentExistsSql } from '../../file-security/promoted-file.guard';

export type SearchSqlValue = string | number | boolean | Date | readonly string[];

export interface SearchSqlFragment {
  sql: string;
  params: readonly SearchSqlValue[];
}

export interface BuiltSearchFilter {
  whereSql: string;
  params: SearchSqlValue[];
}

export interface BuildSearchFilterInput {
  filters?: SearchFiltersDto | undefined;
  scope?: SearchSqlFragment | undefined;
}

export const denyAllSearchScope: SearchSqlFragment = {
  sql: 'FALSE',
  params: [],
};

export function isVaultCatalogJsonFile(
  filename: string, mimeType: string, ...sourceFilenames: (string | null | undefined)[]
): boolean {
  return [filename, ...sourceFilenames].some((name) => /\.json$/iu.test(name?.trim() ?? '')) ||
    /^(?:text\/json|application\/(?:json|[a-z0-9!#$&^_.+-]+\+json))$/iu.test(mimeType.split(';')[0]?.trim() ?? '');
}

export function vaultCatalogFilenameRef(filename: string): string {
  return createHash('sha256').update('vault-filename-v1\0').update(filename.normalize('NFC').trim().toLowerCase())
    .digest('hex');
}

export const vaultCatalogNonJsonSql = `EXISTS (
  SELECT 1 FROM documents catalog_document
  JOIN document_versions catalog_version
    ON catalog_version.tenant_id = catalog_document.tenant_id
   AND catalog_version.document_id = catalog_document.document_id
   AND catalog_version.version_status = 'current'
  JOIN file_objects catalog_file
    ON catalog_file.tenant_id = catalog_version.tenant_id
   AND catalog_file.file_object_id = catalog_version.file_object_id
  WHERE catalog_document.tenant_id = idx.tenant_id
    AND catalog_document.document_id = idx.document_id
    AND catalog_version.version_id = idx.version_id
    AND COALESCE(catalog_document.amic_os_filename, '') !~* '[.]json[[:space:]]*$'
    AND catalog_file.normalized_filename !~* '[.]json[[:space:]]*$'
    AND catalog_file.original_filename !~* '[.]json[[:space:]]*$'
    AND btrim(split_part(catalog_file.mime_type, ';', 1))
      !~* '^(text/json|application/(json|[a-z0-9!#$&^_.+-]+[+]json))$'
)`;

export const searchExtractionStatusSql = `
  coalesce((
    SELECT cd.extraction_status
    FROM canonical_documents cd
    WHERE cd.tenant_id = idx.tenant_id
      AND cd.version_id = idx.version_id
    LIMIT 1
  ), 'pending')
`;

export const searchDocumentLegalHoldSql = `
  EXISTS (
    SELECT 1
    FROM documents document_hold_filter
    WHERE document_hold_filter.tenant_id = idx.tenant_id
      AND document_hold_filter.document_id = idx.document_id
      AND document_hold_filter.legal_hold = true
  )
`;

export const searchMatterLegalHoldSql = `
  EXISTS (
    SELECT 1
    FROM matters matter_hold_filter
    WHERE matter_hold_filter.tenant_id = idx.tenant_id
      AND matter_hold_filter.matter_id = idx.matter_id
      AND matter_hold_filter.legal_hold = true
  )
`;

export const searchConfidentialityLevelSql = `
  (
    SELECT confidentiality_doc.confidentiality_level
    FROM documents confidentiality_doc
    WHERE confidentiality_doc.tenant_id = idx.tenant_id
      AND confidentiality_doc.document_id = idx.document_id
    LIMIT 1
  )
`;

export const searchPrivilegeStatusSql = `
  (
    SELECT privilege_doc.privilege_status
    FROM documents privilege_doc
    WHERE privilege_doc.tenant_id = idx.tenant_id
      AND privilege_doc.document_id = idx.document_id
    LIMIT 1
  )
`;

export const searchLegalHoldSql = `
  CASE
    WHEN ${searchDocumentLegalHoldSql} THEN 'document_hold'
    WHEN ${searchMatterLegalHoldSql} THEN 'matter_hold'
    ELSE 'no_hold'
  END
`;

export const searchRecordsStatusSql = `
  CASE
    WHEN idx.document_status = 'archived' THEN 'archived'
    WHEN idx.document_status = 'disposal_locked' THEN 'disposal_locked'
    ELSE 'active'
  END
`;

interface BindingState {
  params: SearchSqlValue[];
}

function likeContains(value: string): string {
  return `%${value.replace(/[\\%_]/g, (match) => `\\${match}`)}%`;
}

@Injectable()
export class SearchFilterBuilder {
  build(input: BuildSearchFilterInput = {}): BuiltSearchFilter {
    const filters = searchFiltersSchema.parse(input.filters ?? {});
    const fragments: SearchSqlFragment[] = [
      input.scope ?? denyAllSearchScope,
      { sql: 'idx.document_status <> ?', params: ['deleted'] },
      { sql: promotedDocumentExistsSql('idx', 'idx'), params: [] },
      { sql: `EXISTS (
        SELECT 1
        FROM documents current_document
        JOIN document_versions current_version
          ON current_version.tenant_id = current_document.tenant_id
          AND current_version.document_id = current_document.document_id
          AND current_version.version_id = idx.version_id
        WHERE current_document.tenant_id = idx.tenant_id
          AND current_document.document_id = idx.document_id
          AND current_document.matter_id = idx.matter_id
          AND current_document.status = idx.document_status
          AND current_document.status <> 'deleted'
          AND current_version.version_status = idx.version_status
      )`, params: [] },
    ];

    const versionStatus: SearchVersionStatus = filters.versionStatus ?? 'current';
    if (versionStatus !== 'all') {
      fragments.push({ sql: 'idx.version_status = ?', params: [versionStatus] });
    }

    if (filters.matterId) {
      fragments.push({ sql: 'idx.matter_id = ?', params: [filters.matterId] });
    }
    if (filters.folderId) {
      fragments.push({ sql: `EXISTS (
        SELECT 1 FROM documents folder_filter
        WHERE folder_filter.tenant_id = idx.tenant_id
          AND folder_filter.document_id = idx.document_id
          AND folder_filter.folder_id = ?
      )`, params: [filters.folderId] });
    }
    if (filters.clientId) {
      fragments.push({ sql: 'idx.client_id = ?', params: [filters.clientId] });
    }
    if (filters.title) {
      fragments.push({
        sql: "idx.title ILIKE ? ESCAPE '\\'",
        params: [likeContains(filters.title)],
      });
    }
    if (filters.matterCode) {
      fragments.push({
        sql: `
          EXISTS (
            SELECT 1
            FROM matters matter_filter
            WHERE matter_filter.tenant_id = idx.tenant_id
              AND matter_filter.matter_id = idx.matter_id
              AND (
                coalesce(nullif(matter_filter.metadata_json ->> 'lawosMatterCode', ''),
                  matter_filter.matter_code) ILIKE ? ESCAPE '\\'
              )
          )
        `,
        params: [likeContains(filters.matterCode)],
      });
    }
    if (filters.matterName) {
      fragments.push({
        sql: `
          EXISTS (
            SELECT 1
            FROM matters matter_filter
            WHERE matter_filter.tenant_id = idx.tenant_id
              AND matter_filter.matter_id = idx.matter_id
              AND matter_filter.matter_name ILIKE ? ESCAPE '\\'
          )
        `,
        params: [likeContains(filters.matterName)],
      });
    }
    if (filters.clientName) {
      fragments.push({
        sql: `
          EXISTS (
            SELECT 1
            FROM clients client_filter
            WHERE client_filter.tenant_id = idx.tenant_id
              AND client_filter.client_id = idx.client_id
              AND client_filter.name ILIKE ? ESCAPE '\\'
          )
        `,
        params: [likeContains(filters.clientName)],
      });
    }
    if (filters.clientCode) {
      fragments.push({
        sql: `
          EXISTS (
            SELECT 1
            FROM clients client_code_filter
            WHERE client_code_filter.tenant_id = idx.tenant_id
              AND client_code_filter.client_id = idx.client_id
              AND (
                client_code_filter.client_id::text ILIKE ? ESCAPE '\\'
                OR client_code_filter.metadata_json ->> 'lawosClientId' ILIKE ? ESCAPE '\\'
                OR client_code_filter.metadata_json ->> 'matterAppClientId' ILIKE ? ESCAPE '\\'
                OR client_code_filter.metadata_json ->> 'clientCode' ILIKE ? ESCAPE '\\'
              )
          )
        `,
        params: [
          likeContains(filters.clientCode),
          likeContains(filters.clientCode),
          likeContains(filters.clientCode),
          likeContains(filters.clientCode),
        ],
      });
    }
    if (filters.documentType) {
      const types = Array.isArray(filters.documentType)
        ? filters.documentType
        : [filters.documentType];
      fragments.push({ sql: 'idx.document_type = ANY(?::text[])', params: [types] });
    }
    if (filters.mimeType) {
      const mimeTypes = Array.isArray(filters.mimeType) ? filters.mimeType : [filters.mimeType];
      fragments.push({
        sql: `EXISTS (
          SELECT 1
          FROM document_versions mime_version_filter
          JOIN file_objects mime_file_filter
            ON mime_file_filter.tenant_id = mime_version_filter.tenant_id
           AND mime_file_filter.file_object_id = mime_version_filter.file_object_id
          WHERE mime_version_filter.tenant_id = idx.tenant_id
            AND mime_version_filter.document_id = idx.document_id
            AND mime_version_filter.version_id = idx.version_id
            AND mime_file_filter.mime_type = ANY(?::text[])
        )`,
        params: [mimeTypes],
      });
    }
    if (filters.tags?.length) {
      fragments.push({
        sql: `(EXISTS (
          SELECT 1
          FROM document_tags tag_filter
          WHERE tag_filter.tenant_id = idx.tenant_id
            AND tag_filter.document_id = idx.document_id
            AND tag_filter.tag = ANY(?::text[])
        ) OR EXISTS (
          SELECT 1
          FROM documents metadata_tag_filter
          WHERE metadata_tag_filter.tenant_id = idx.tenant_id
            AND metadata_tag_filter.document_id = idx.document_id
            AND jsonb_exists_any(metadata_tag_filter.amic_os_business_info -> 'tags', ?::text[])
        ))`,
        params: [filters.tags, filters.tags],
      });
    }
    if (filters.confidentialityLevel) {
      fragments.push(this.confidentialityFilter(filters.confidentialityLevel));
    }
    if (filters.extractionStatus) {
      fragments.push({
        sql: `${searchExtractionStatusSql} = ?`,
        params: [filters.extractionStatus],
      });
    }
    if (filters.ocrConfidence) {
      fragments.push(this.ocrConfidenceFilter(filters.ocrConfidence));
    }
    if (filters.legalHold) {
      fragments.push(this.legalHoldFilter(filters.legalHold));
    }
    if (filters.recordsStatus) {
      fragments.push(this.recordsStatusFilter(filters.recordsStatus));
    }
    if (filters.privilegeStatus) {
      fragments.push(this.privilegeFilter(filters.privilegeStatus));
    }
    if (filters.dateBasis === 'created_or_modified' && filters.dateFrom && filters.dateTo) {
      fragments.push(dateRangeFilter(filters.dateFrom, filters.dateTo));
    } else {
      if (filters.dateFrom) {
        fragments.push(dateBoundaryFilter(filters.dateBasis, 'from', filters.dateFrom));
      }
      if (filters.dateTo) {
        fragments.push(dateBoundaryFilter(filters.dateBasis, 'to', filters.dateTo));
      }
    }

    const state: BindingState = { params: [] };
    const clauses = fragments.map((fragment) => this.bindFragment(fragment, state));
    return {
      whereSql: `WHERE ${clauses.join('\n  AND ')}`,
      params: state.params,
    };
  }

  private legalHoldFilter(value: SearchLegalHold): SearchSqlFragment {
    if (value === 'document_hold') return { sql: searchDocumentLegalHoldSql, params: [] };
    if (value === 'matter_hold') return { sql: searchMatterLegalHoldSql, params: [] };
    return {
      sql: `NOT (${searchDocumentLegalHoldSql}) AND NOT (${searchMatterLegalHoldSql})`,
      params: [],
    };
  }

  private confidentialityFilter(value: SearchConfidentialityLevel): SearchSqlFragment {
    return { sql: `${searchConfidentialityLevelSql} = ?`, params: [value] };
  }

  private privilegeFilter(value: SearchPrivilegeStatus): SearchSqlFragment {
    return { sql: `${searchPrivilegeStatusSql} = ?`, params: [value] };
  }

  private ocrConfidenceFilter(value: SearchOcrConfidence): SearchSqlFragment {
    if (value === 'ocr_low_confidence') return { sql: 'idx.ocr_low_confidence = true', params: [] };
    return denyAllSearchScope;
  }

  private recordsStatusFilter(value: SearchRecordsStatus): SearchSqlFragment {
    if (value === 'active') {
      return { sql: "idx.document_status NOT IN ('archived', 'disposal_locked')", params: [] };
    }
    return { sql: 'idx.document_status = ?', params: [value] };
  }

  private bindFragment(fragment: SearchSqlFragment, state: BindingState): string {
    let nextParam = 0;
    const sql = fragment.sql.replace(/\?/g, () => {
      if (nextParam >= fragment.params.length) {
        throw new Error('Search SQL fragment has fewer params than placeholders');
      }
      state.params.push(fragment.params[nextParam]!);
      nextParam += 1;
      return `$${state.params.length}`;
    });
    if (nextParam !== fragment.params.length) {
      throw new Error('Search SQL fragment has more params than placeholders');
    }
    return `(${sql})`;
  }
}

function dateBoundaryFilter(
  basis: SearchDateBasis | undefined,
  direction: 'from' | 'to',
  value: string,
): SearchSqlFragment {
  const operator = direction === 'from' ? '>=' : '<=';
  const date = new Date(value);
  const created = `EXISTS (
    SELECT 1
    FROM documents date_filter
    WHERE date_filter.tenant_id = idx.tenant_id
      AND date_filter.document_id = idx.document_id
      AND date_filter.created_at ${operator} ?
  )`;
  if (basis === 'created') return { sql: created, params: [date] };
  if (basis === 'created_or_modified') {
    return {
      sql: `(idx.updated_at ${operator} ? OR ${created})`,
      params: [date, date],
    };
  }
  // document_search_index.updated_at is populated from documents.updated_at by the indexer.
  return { sql: `idx.updated_at ${operator} ?`, params: [date] };
}

function dateRangeFilter(dateFrom: string, dateTo: string): SearchSqlFragment {
  const from = new Date(dateFrom);
  const to = new Date(dateTo);
  return {
    sql: `(idx.updated_at >= ? AND idx.updated_at <= ? OR EXISTS (
      SELECT 1
      FROM documents date_filter
      WHERE date_filter.tenant_id = idx.tenant_id
        AND date_filter.document_id = idx.document_id
        AND date_filter.created_at >= ?
        AND date_filter.created_at <= ?
    ))`,
    params: [from, to, from, to],
  };
}
