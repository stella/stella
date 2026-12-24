/**
 * Bounds the server enforces and the client also has to know.
 *
 * Each value here was a literal copied into apps/web with a comment naming
 * the API-side constant it tracked. A comment is not a check: a raised or
 * lowered server bound leaves the copy compiling and silently wrong, so the
 * client under- or over-fetches, or disables a control at the wrong count.
 * Both sides import from here instead; apps/api re-exports them through its
 * own `LIMITS` so server call sites keep one lookup table.
 */

import { UPLOAD_DOCUMENT_MAX_BYTES } from "./document-version-upload";
import { READER_ANNOTATION_QUOTE_MAX_LENGTH } from "./legal-reader-annotations";

/** Bun's 128 MiB default ingress ceiling, shared with request schemas. */
export const HTTP_REQUEST_BODY_MAX_BYTES = 128 * 1024 * 1024;

/**
 * Max length of a short required text field such as a matter or contact
 * name. The API schema rejects longer input, and inputs bound to those
 * fields cap typing at the same length.
 */
export const DEFAULT_VARCHAR_MAX_LENGTH = 256;

export const CONTACT_WRITE_LIMITS = {
  nameAffixMaxLength: 32,
  namePartMaxLength: DEFAULT_VARCHAR_MAX_LENGTH,
  organizationNameMaxLength: 512,
  displayNameMaxLength: 512,
  customFieldMaxLength: { label: 128, value: 2000 },
  paymentTermDaysMax: 365,
} as const;

export const AGENT_CLAIM_CODE_MAX_LENGTH = 32;

/**
 * Max time entries one approval request may name. The approver's selection is
 * sent in batches of at most this many entries.
 */
export const TIME_ENTRIES_APPROVAL_BATCH_MAX = 200;

/** Max input documents a single flow run may be launched against. */
export const FLOW_RUN_INPUT_ENTITIES_MAX = 50;

/**
 * Zero-based list nesting levels a clause paragraph's numbering may carry.
 * OOXML numbering defines nine levels (`w:ilvl` 0..8). The API rejects a level
 * outside this range, so the clause editor keeps deeper nesting at the deepest
 * supported level.
 */
export const CLAUSE_NUMBERING_LEVEL_LIMITS = { min: 0, max: 8 } as const;

export const CLAUSE_LANGUAGE_MAX_LENGTH = 10;
export const TEMPLATE_GUIDANCE_MAX_LENGTH = 10_000;

/** Font sizes use OOXML half-points. Margins, indents and spacing share a point range. */
export const STYLE_SET_EDITOR_LIMITS = {
  fontFamilyMaxLength: 128,
  fontSizePt: { min: 1, max: 400, step: 0.5 },
  layoutPt: { min: 0, max: 1440 },
} as const;

/**
 * Enabled skills an agent surface exposes: chat `load-skill`, template field
 * generators, and the MCP skill tools. The composer's slash menu must not
 * offer a skill the model cannot load.
 */
export const AGENT_SKILLS_CHAT_METADATA_MAX = 200;

/** Max page size for one entity's DOCX suggestion list. */
export const DOCX_SUGGESTIONS_PAGE_SIZE_MAX = 200;

/**
 * Max pending DOCX suggestions one document may hold. Create refuses a batch
 * past it, so the client's pending hydration (capped at the same value) is
 * complete, and one bulk reject (capped at the same value) covers every
 * pending row.
 */
export const DOCX_SUGGESTIONS_PENDING_MAX = 1000;

/**
 * Per-organization cap on matters (workspaces), enforced on create. The client
 * hides "new matter" surfaces at the cap.
 */
export const WORKSPACES_PER_ORGANIZATION_MAX = 1000;

/**
 * Max properties (columns) one matter may define. The client disables the
 * add-column affordances at the cap; the server rejects past it. Sized for a
 * graded playbook grid: a graded position materialises two columns (its ASK
 * column and its verdict column), so this covers 150 graded positions.
 */
export const PROPERTIES_PER_WORKSPACE_MAX = 300;

/**
 * Max inputs one AI column may depend on. Independent of the properties cap:
 * a prompt reads a hand-picked set of columns, not every column. The client
 * disables the add-input affordances at the cap and keeps Save disabled past
 * it; the server rejects a create past it and an update that grows a stored
 * list past it.
 */
export const PROPERTY_DEPENDENCIES_PER_PROPERTY_MAX = 16;

/**
 * Max sorts one view layout or one list/window request may carry. Deliberately
 * independent of the properties cap: a sort tuple is a hand-picked ordering, a
 * handful of keys deep, not one entry per column. It also sizes the entity
 * window cursor's byte budget (one projected value per sort key), which must
 * not grow with the column cap.
 */
export const VIEW_SORTS_MAX = 8;

/**
 * Max top-level filter conditions one view layout or one list/window request
 * may carry, and the max children of any one condition group. Independent of
 * the properties cap: a filter set is a hand-built predicate list, not one
 * entry per column. The client disables the add-filter affordances at the
 * cap; the server rejects past it.
 */
export const VIEW_FILTERS_MAX = 32;

/**
 * Max entities (rows) one matter may hold. The client disables the
 * add-row affordances at the cap; the server rejects past it.
 */
export const ENTITIES_PER_WORKSPACE_MAX = 10_000;

/**
 * Years covered by a decision's incoming-citation timeline, ending with the
 * current year. The server aggregates only this span; the client draws only
 * this span, so an old decision does not stretch the strip back to its date.
 */
export const CASE_LAW_CITATION_TIMELINE_MAX_YEARS = 60;

/** Raw incoming edges considered by bounded citation summaries and rankings. */
export const CASE_LAW_CITATION_SUMMARY_SCAN_LIMIT = 2048;

/**
 * Decisions one research-answer run request may queue. The server rejects a
 * longer list, so a client with more rows on screen than this has to send them
 * in batches rather than lose the whole run to a validation error.
 */
export const CASE_LAW_RESEARCH_RUN_DECISIONS_MAX = 100;

/**
 * Question columns one organization may add. The client hides the add-column
 * affordance at the cap; the server rejects past it. Enforced on create alone,
 * so an organization carried over from the per-table model can hold more than
 * this without any of them being refused a read or a run.
 */
export const CASE_LAW_RESEARCH_COLUMNS_PER_ORGANIZATION_MAX = 20;

/**
 * Decisions a question-column prompt suggestion may be grounded in. The client
 * sends the rows it has on screen up to this many; the server rejects a longer
 * list, reads those decisions through the public gate itself, and quotes only
 * their published headnotes.
 */
export const CASE_LAW_RESEARCH_SUGGEST_SAMPLES_MAX = 5;

/**
 * Deepest result a page of case-law decisions may reach (`offset + limit`),
 * on the search and on the browse listing alike. A page addressed by offset
 * costs one request whatever its depth, but the search still ranks every
 * result in front of it: past this depth the reader is better served by a
 * narrower search than by a slower page. The web pager derives its last page
 * button from it, and the API refuses a request past it before any read.
 */
export const CASE_LAW_RESULT_DEPTH_MAX = 500;

/**
 * Page sizes the public law tables offer. Shared so a server-side check (the
 * seeded case-law corpus spanning several pages) reads the sizes the pager
 * actually offers.
 */
export const PUBLIC_LAW_PAGE_SIZES = [25, 50, 100] as const;

/** Shared search bounds enforced by the API and its clients. */
export const SEARCH_QUERY_MAX_LENGTH = 500;
/** The excerpt of a search hit a preview request may name. */
export const SEARCH_PREVIEW_EXCERPT_MAX_LENGTH = 500;

/**
 * UTF-8 bytes of a search query carried in a URL. Each byte may be
 * percent-encoded to three, so the query stays inside the edge's query-string
 * limit beside the route's other parameters: 400 ASCII characters, or about
 * 200 to 300 accented ones.
 */
export const SEARCH_QUERY_PARAM_MAX_BYTES = 400;

const utf8ByteLengthOf = (codePoint: number): number => {
  if (codePoint < 0x80) {
    return 1;
  }
  if (codePoint < 0x8_00) {
    return 2;
  }
  return codePoint < 0x1_00_00 ? 3 : 4;
};

/**
 * A statute list's title filter, in UTF-8 bytes: the list's other filters and
 * its cursor take the rest of what a query string carries. A title matches a
 * fragment of itself, so a cut filter still finds what the whole one would.
 */
export const STATUTE_TITLE_QUERY_MAX_BYTES = 128;

/**
 * A search query cut to what a URL parameter admits: at most
 * `SEARCH_QUERY_MAX_LENGTH` UTF-16 units and `maxBytes` UTF-8 bytes
 * (`SEARCH_QUERY_PARAM_MAX_BYTES` unless the parameter takes fewer), never
 * splitting a character. A lone surrogate counts as the three-byte
 * replacement character it is encoded as.
 */
export const clampSearchQueryParam = (
  text: string,
  maxBytes: number = SEARCH_QUERY_PARAM_MAX_BYTES,
): string => {
  let units = 0;
  let bytes = 0;
  for (const character of text) {
    const nextBytes = bytes + utf8ByteLengthOf(character.codePointAt(0) ?? 0);
    const nextUnits = units + character.length;
    if (nextUnits > SEARCH_QUERY_MAX_LENGTH || nextBytes > maxBytes) {
      break;
    }
    units = nextUnits;
    bytes = nextBytes;
  }
  return text.slice(0, units);
};

/** Display title of a saved law-history document, shared with its writer. */
export const SEARCH_HISTORY_TITLE_MAX_LENGTH = 512;

/** Entries one best-effort history import request accepts. */
export const SEARCH_HISTORY_IMPORT_MAX = 300;

/**
 * Max quoted characters of a list item's document source, attached by hand or
 * proposed by a generation candidate. A source is a spot in the document, so
 * it takes the spot quote bound; verification pins quotes no longer than this
 * either.
 */
export const LEGAL_LIST_SOURCE_QUOTE_MAX_LENGTH =
  READER_ANNOTATION_QUOTE_MAX_LENGTH;

/** Character budget for app-only decision pages and provision previews. */
export const READER_PAGE_MAX_CHARS = 60_000;
export const READER_PROVISION_ANCHOR_MIN_CHARS = 1;
export const READER_PROVISION_ANCHOR_MAX_CHARS = 256;

export const DOCUMENT_VERSION_ANNOTATION_LIMITS = {
  labelMaxLength: 128,
  descriptionMaxLength: 1024,
} as const;

/**
 * Smallest file a presigned upload may declare, single or in a dropped folder.
 * An empty document is never a legitimate upload, so the API refuses it before
 * minting a URL, and a folder drop sends empty files down the single-file path
 * where the user sees that refusal for the file alone.
 */
export const UPLOAD_FILE_MIN_BYTES = 1;

/**
 * Largest document a presigned upload may declare. The browser refuses a
 * larger file before reading it, and a folder drop sends it down the
 * single-file path where the user sees that refusal for the file alone.
 * Defined beside the upload transport, which the published CLI copies.
 */
export { UPLOAD_DOCUMENT_MAX_BYTES };

/** Connected services whose tools the AI gets, in the order they were connected. */
export const MCP_GATEWAY_CONNECTORS_MAX = 20;

/**
 * What a multipart request may carry besides its file: the boundaries, the
 * part headers and the scalar fields beside it.
 */
export const MULTIPART_ENVELOPE_MAX_BYTES = 1024 * 1024;

/**
 * Largest document one multipart request through the API may carry. The
 * server refuses a body above `HTTP_REQUEST_BODY_MAX_BYTES` before any route
 * runs, and the form is read into memory whole, so this is that ceiling less
 * the envelope. A larger document goes through a presigned upload.
 */
export const MULTIPART_DOCUMENT_MAX_BYTES = Math.min(
  UPLOAD_DOCUMENT_MAX_BYTES,
  HTTP_REQUEST_BODY_MAX_BYTES - MULTIPART_ENVELOPE_MAX_BYTES,
);

/**
 * Largest file uploaded into an existing skill as one resource. Its text must
 * also fit the stored resource cap (`SKILL_PACKAGE_LIMITS.resourceMaxChars`);
 * the browser refuses a larger file before reading it.
 */
export const SKILL_RESOURCE_UPLOAD_MAX_BYTES = 5 * 1024 * 1024;

/**
 * Size bounds, in PDF points, of a visible signature stamp: legible, and never
 * a page-covering box. The browser keeps a drawn stamp inside them and the
 * API refuses a stamp outside them.
 */
export const PDF_SIGNING_STAMP_SIZE_LIMITS_PT = {
  maxHeight: 200,
  maxWidth: 400,
  minHeight: 24,
  minWidth: 72,
} as const;
