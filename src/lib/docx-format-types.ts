import type { DocxNodeAddress } from "@oleafly/ai-tools";
import type { OoxmlElement, OoxmlPart } from "@docx-editor.dev/core/store";

export type DocxFormatJson = null | boolean | number | string | DocxFormatJson[] | { [key: string]: DocxFormatJson };
export type DocxFormatProperties = { [key: string]: DocxFormatJson };
export type DocxFormatRole =
  | "document_title" | "author" | "affiliation" | "abstract_heading" | "abstract"
  | "keywords" | "heading" | "body" | "caption" | "reference" | "table"
  | "header" | "footer" | "footnote" | "endnote" | "unknown";
export type DocxFormatRegionRole =
  | "front_matter" | "body" | "references" | "appendix" | "mixed" | "unknown";

export interface DocxFormatRoleBasis {
  source: "style_id" | "style_name" | "outline_level" | "content" | "story" | "context";
  value: string;
  certainty: "explicit" | "inferred" | "uncertain";
}

export interface DocxFormatRegion {
  section_object_id: string;
  role: DocxFormatRegionRole;
  role_basis: DocxFormatRoleBasis[];
}

export interface DocxFormatTableContext {
  table_object_id: string;
  row_index: number;
  row_count: number;
  column_index?: number;
  column_count?: number;
  conditions: string[];
}

export interface DocxFormatNodeLocation {
  part: string;
  path: number[];
  node_address?: DocxNodeAddress;
}

interface DocxFormatSource extends DocxFormatNodeLocation {
  object_id: string;
}

export interface DocxFormatObject extends DocxFormatSource {
  kind: string;
  role: DocxFormatRole;
  role_basis: DocxFormatRoleBasis[];
  region?: DocxFormatRegion;
  table_context?: DocxFormatTableContext;
  text?: string;
  style_id?: string;
  properties: DocxFormatProperties;
  declared: DocxFormatProperties;
  evidence: DocxFormatProperties;
}

export interface DocxEmbeddedReadGap extends DocxFormatObject {
  kind: "alt_chunk" | "ole";
  read_gap: { code: string; detail: string; relationship_id?: string; related_part?: string };
}

export interface DocxFormatStyleDefinition extends DocxFormatSource {
  style_id: string;
  name: string | null;
  type: string;
  based_on: string | null;
  role: DocxFormatRole;
  role_basis: DocxFormatRoleBasis[];
  /** Original style declaration, including types the effective resolver does not interpret. */
  declared?: DocxFormatProperties;
  effective_status?: "paragraph_and_run" | "run" | "declaration_only";
  properties: {
    paragraph: DocxFormatProperties;
    run: DocxFormatProperties;
    script_usage: {
      latin: true;
      east_asian: true;
      complex: true;
      other: true;
    };
  };
}

export interface DocxFormatSnapshotV1 {
  method_version?: string;
  schema_version: 1;
  source_sha256: string;
  engine: { name: "@docx-editor.dev/core"; version: string };
  parts: {
    name: string;
    content_type: string | null;
    byte_length: number;
    sha256: string;
    xml: boolean;
    status: "parsed" | "binary" | "unparsed";
    node_count: number;
  }[];
  style_definitions?: DocxFormatStyleDefinition[];
  objects: DocxFormatObject[];
  capabilities: {
    package_entries: "all";
    raw_part_bytes: true;
    xml_tree_query: true;
    relationship_query: true;
    effective_paragraphs: true;
    effective_runs: true;
    effective_sections: true;
    effective_tables: "semantic_structure";
    role_assignment: "evidence_with_uncertainty";
    rendered_pagination: false;
    journal_compliance: false;
    path_addressing: "canonical_tree_child_indices";
  };
  unsupported: { code: string; detail: string; object_ids: string[] }[];
}

export type DocxFormatQueryRequest =
  | { kind: "part"; part: string; format: "bytes" | "text" | "tree" }
  | {
      kind: "nodes";
      part?: string;
      node_address?: DocxNodeAddress;
      namespace_uri?: string;
      local_name?: string;
      attribute?: { namespace_uri?: string; local_name: string; value?: string };
      offset?: number;
      limit?: number;
    }
  | { kind: "relationships"; part?: string };

export type DocxFormatQueryResult = {
  schema_version: 1;
  source_sha256: string;
} & (
  | { kind: "part"; part: string; format: "bytes"; data: Uint8Array }
  | { kind: "part"; part: string; format: "text"; data: string }
  | { kind: "part"; part: string; format: "tree"; data: DocxFormatJson }
  | { kind: "nodes"; nodes: (Omit<DocxFormatSource, "object_id"> & { node: DocxFormatProperties })[]; total: number; next_offset: number | null }
  | { kind: "relationships"; relationships: DocxFormatProperties[] }
);

export interface DocxFormatFacts {
  snapshot: DocxFormatSnapshotV1;
  documentPart: OoxmlPart;
  stylesRoot: OoxmlElement | null;
  query(request: DocxFormatQueryRequest): DocxFormatQueryResult;
  addressableParagraphIds: ReadonlyMap<string, string>;
  embeddedGaps: readonly DocxEmbeddedReadGap[];
  storyFields(): readonly DocxExportField[];
}

export interface DocxExportField extends DocxFormatNodeLocation {
  paragraph_object_id?: string;
  model_offset?: number;
  end?: DocxFormatNodeLocation;
  paragraph_count: number;
  simple: boolean;
  instruction: string;
  cached_result?: string;
  bookmark?: {
    name: string;
    status: "present" | "missing" | "ambiguous";
    paragraph?: DocxFormatSource;
    expected_number?: string;
    expected_text?: string;
  };
}
