// Dev-only exporter: projects the safe-handler universe down to a capability
// catalog and writes a deterministic JSON snapshot
// (`packages/cli/capabilities/*.json`).
//
// A "capability" is any safe handler whose `mcp` disposition is `tool`,
// `covered`, or `capability` (an `internal` disposition is a permanent reviewed
// waiver, so it stays out of the catalog). Membership is derived from the
// disposition that already exists on every handler config; there is no new
// per-handler annotation. The `mcp` field on each entry carries the disposition
// through (`tool`/`covered` name their curated tool; `capability` names its
// reason). Each entry is
// a pure projection of the handler's config: id (from the file path), input JSON
// Schema (`body`/`params`/`query`, rendered from the route's valibot
// schemas), permissions, handler-scope kind, access (read/write) + destructive
// flag, and the MCP OAuth scope for the capability's domain.
//
// Each capability is a compact JSON shard with sorted object keys. Each
// entry's input schema goes through `$defs` compaction (repeated subschemas
// hoisted, occurrences replaced by same-document `$ref`s), then must fit
// MAX_CAPABILITY_SCHEMA_BYTES. Compaction is asserted lossless per capability:
// re-expanding must reproduce the source serialization byte for byte, including
// its original key and array order, or the export fails. An entry over the cap after
// compaction also fails the export — no capability ships without a describable
// input shape.
//
// Modes:
//   bun --env-file=apps/api/.env apps/api/scripts/export-capability-catalog.ts
//       regenerate coverage and embedded API runtime data
//   bun --env-file=apps/api/.env apps/api/scripts/export-capability-catalog.ts --check
//       drift guard: regenerate in memory and compare coverage
//   bun apps/api/scripts/export-capability-catalog.ts --catalog-only [--out <dir>]
//       write the npm package shards (--check compares them instead); --out
//       names another shard directory than packages/cli/capabilities
//
// Env-dependent by design (it imports the handler graph, which validates the API
// env at module load), so run under `bun --env-file=apps/api/.env`. Wired into
// `bun run verify` and CI next to the CLI registry-snapshot drift guard.
import { panic, Result } from "better-result";
import { readFileSync } from "node:fs";
import { mkdir } from "node:fs/promises";
import path from "node:path";

import { printError } from "@stll/errors";
import { rejectionCause } from "@stll/errors/rejection-cause";

import { parseCapabilityCatalog } from "../../../packages/cli/src/capability-catalog-load";
import { expandSchemaDefs } from "../../../packages/cli/src/expand-schema-defs";
import { buildCliRouteTree } from "../../../packages/cli/src/generate-capability-tree";
import type { RouteNode } from "../../../packages/cli/src/route-types";
// Pure CLI generator modules (constants, classes, pure functions; no env, no
// I/O at import time), imported relatively because `@stll/cli`'s exports map
// only exposes its bin entry. The coverage doc computes each capability's REAL
// generated command path through the same `buildCliRouteTree` codegen uses, so
// collision fallbacks (curated command wins, capability relocates under
// `stella capability <domain> <action>`) are never hand-replicated here.
import type { Middleware, RouteEntry } from "../src/http/route";
import type { CapabilityTransport } from "../src/lib/capability-transport";
import {
  isTransportInvocable,
  transportFileResponse,
} from "../src/lib/capability-transport";
import { FEATURE_REGISTRY } from "../src/lib/feature-access/registry";
import {
  type CatalogServiceClassification,
  type ServiceClassification,
  VALIDATED_INPUT_SERVICE_CLASSIFICATION,
} from "../src/lib/rate-limit/service-classification";
import type { RouteGate } from "../src/lib/route-gates";
import type { HandlerKind } from "../src/lib/safe-handler-factories";
import { CONTEXT_FIDELITY_WAIVERS } from "../src/mcp/capability-waivers";
import type { McpReadClass, McpToolDefinition } from "../src/mcp/tool-types";
import { WRITE_PRIMITIVE_SCOPES } from "../src/mcp/write-primitive-scopes";
import {
  type AccessResolution,
  CANONICAL_ACTION_VERBS,
  CAPABILITY_ID_SEGMENT_PATTERN,
  type CapabilityDispatchRecord,
  type CapabilityInputSchema,
  checkCapabilityRouteGates,
  checkTransportAgainstDerived,
  compareCapabilityIds,
  compareScopeStrictness,
  deriveActionVerb,
  deriveCapabilityId,
  deriveDomain,
  deriveHandlerImportPath,
  DOMAIN_ACTION_VERBS,
  findInlineCapabilityMismatches,
  inputSchemaByteSize,
  isAllowedActionVerb,
  isDestructiveName,
  isWellFormedCapabilityId,
  MAX_CAPABILITY_SCHEMA_BYTES,
  parseCapabilityTransport,
  readScopeForDomainScope,
  resolveAccess,
  resolveCapabilityDeploymentFeature,
  resolveHandlerKind,
  resolveScope,
  reviewedInvoiceManagementEndpoints,
  scanBinarySchemaFields,
  scanContextFidelity,
  scanFileResponseReturns,
  serializeCatalog,
  serializeCoverageDoc,
  serializeDispatchModule,
  WRITE_ONLY_SCOPES,
  writePrimitivesImportedBy,
} from "./lib/capability-catalog";
import {
  buildInputSchema,
  parseFeatureRequirement,
} from "./lib/capability-input-schema";
import {
  serializeCapabilityShard,
  syncCapabilityShards,
} from "./lib/capability-shards";
import {
  type CompactedCapabilityInputSchema,
  compactSchemaDefs,
} from "./lib/compact-schema-defs";
import {
  discoverSafeHandlers,
  isRecord,
  type ParsedExposure,
  REPO_ROOT,
} from "./lib/enumerate-safe-handlers";
import {
  assertFeatureAccessDeclarations,
  type ModuleSummaryStore,
} from "./lib/feature-access-declarations";
import {
  EMPTY_CAPABILITY_BINDINGS,
  hidePreviousRuntime,
  withoutPreviousRuntime,
} from "./lib/previous-capability-runtime";
import { relativePathWithin, toPosixPath } from "./lib/repo-relative-path";
import { writeCapabilityRuntime } from "./lib/write-capability-runtime";

const CATALOG_PATH = path.resolve(REPO_ROOT, "packages/cli/capabilities");

// Generated capability-coverage table: one section per domain plus the
// permanent internal-waiver summary, drift-guarded alongside the JSON/dispatch
// artifacts above (see `serializeCoverageDoc`).
const COVERAGE_DOC_INPUT = "docs/capability-coverage.md";
export const CI_MARKDOWN_READER_INPUTS = [COVERAGE_DOC_INPUT];
export const CI_MARKDOWN_READER_COMMAND =
  "bun apps/api/scripts/export-capability-catalog.ts --check";
const COVERAGE_DOC_PATH = path.resolve(REPO_ROOT, COVERAGE_DOC_INPUT);

/**
 * MCP OAuth WRITE/consent scope per capability domain (the first id segment).
 * Each value is the scope a WRITE capability in that domain requires; a READ
 * capability resolves to the scope's read tier (`readScopeForDomainScope`), so
 * a read-only credential is never forced to hold a write grant. Writes reuse
 * their domain's write consent bucket; read-only domains map to the
 * read/admin-read scope their curated tools already use (read == write there).
 * A domain that appears in the catalog but is absent here (and from
 * UNMAPPED_DOMAINS) fails the export, so a new domain cannot ship without a
 * scope decision. Every value must be a real scope in
 * `apps/api/src/mcp/constants.ts`.
 */
const DOMAIN_SCOPE: Record<string, string> = {
  "account-exports": "stella:account_export_write",
  "audit-logs": "stella:admin_read",
  "billing-codes": "stella:billing_write",
  // Corpus reads (decision analysis, ingestion status, matter-link list)
  // alongside matter-link create/delete, which link a global decision into a
  // workspace matter; the domain contains workspace-scoped writes, so it reuses
  // the workspace write bucket rather than the read scope legislation uses.
  "case-law": "stella:matters_write",
  catalogue: "stella:skills",
  // Chat-thread capabilities (list/read threads and messages, rename, update,
  // delete) are workspace-scoped assistant content that should not demand a
  // matters-write consent. They get their own dedicated consent bucket rather
  // than borrowing the workspace write scope.
  chat: "stella:chat",
  dictation: "stella:chat",
  library: "stella:knowledge_write",
  clauses: "stella:knowledge_write",
  // Organization-wide address-book mutations cross matter boundaries, so
  // they require their own consent instead of borrowing a workspace write.
  contacts: "stella:contacts_write",
  // A conflict check reads across every matter of the firm and records the
  // result, so it takes the address-book consent rather than a matter write.
  "conflict-checks": "stella:contacts_write",
  // A full copy of the organization's data, held by owners and admins only:
  // starting one and minting its download links are administrative actions,
  // so they take the admin consent rather than a matter write.
  "data-exports": "stella:admin_write",
  "document-types": "stella:matters_write",
  // Redline suggestions queued on a document: deciding or reopening one is a
  // document review act, so it takes the document write consent.
  "docx-suggestions": "stella:documents_write",
  // A translation run reads a matter document and writes the translated one
  // back as a new document, so it takes the workspace write bucket.
  "document-translations": "stella:matters_write",
  documents: "stella:documents_write",
  entities: "stella:matters_write",
  "entity-views": "stella:matters_write",
  expenses: "stella:billing_write",
  fields: "stella:matters_write",
  // A transcription reads a recording in the matter and writes its
  // transcript back as a new document, like a translation run.
  "recording-transcriptions": "stella:matters_write",
  signals: "stella:matters_write",
  inbox: "stella:matters_write",
  // Now carries invoice create/delete/transition capabilities, not just the
  // read tool, so it reuses the billing write bucket.
  invoices: "stella:billing_write",
  "invoice-reports": "stella:billing_write",
  "client-invoices": "stella:billing_write",
  // A reader's highlights and comments: personal knowledge, like clauses.
  "legal-reader": "stella:knowledge_write",
  legislation: "stella:read",
  "soft-law": "stella:read",
  lists: "stella:matters_write",
  // Assistant memory is replayed into future chat prompts, so it shares the
  // assistant's own consent rather than a workspace write.
  memories: "stella:chat",
  "number-series": "stella:billing_write",
  // The caller's own inbox. Marking one read is per-user bookkeeping, but it
  // is still a write, so it takes the workspace write bucket while listing
  // reads under stella:read.
  notifications: "stella:matters_write",
  "vat-rates": "stella:billing_write",
  "organization-settings": "stella:admin_write",
  organizations: "stella:admin_write",
  playbooks: "stella:knowledge_write",
  // Now carries property create/update/delete capabilities, so it reuses the
  // workspace write bucket rather than the read scope its read tool used.
  properties: "stella:matters_write",
  // Now carries rate-card create/update/delete capabilities, so it reuses the
  // billing write bucket rather than the read scope its resolution tool used.
  rates: "stella:billing_write",
  "saved-time-narratives": "stella:billing_write",
  // `search.results.list`: results across the matters a caller can open, a
  // read-only domain at the read scope. It is not the curated `search` tool,
  // which reads matter knowledge on its own at `stella:search`. Chat results
  // also need `stella:chat`, applied per result type in the handler
  // (`GLOBAL_SEARCH_RESULT_TYPE_SCOPE`).
  search: "stella:read",
  "search-history": "stella:knowledge_write",
  // Report export creates workspace artifacts (entities / template records), so
  // it stays on the workspace write bucket. Unlike chat (which got its own
  // stella:chat scope because thread reads/renames should not demand a
  // matters-write consent), a report export is a genuine workspace write, so a
  // dedicated read-only scope would understate what it does.
  reports: "stella:matters_write",
  "seller-profiles": "stella:billing_write",
  // Browse a connected SharePoint or OneDrive account and copy files into a
  // matter as documents: the copy writes document content, so it takes the
  // document write consent; the browse reads downgrade to the read scope.
  sharepoint: "stella:documents_write",
  skills: "stella:skills",
  "style-sets": "stella:templates",
  tasks: "stella:matters_write",
  "template-packs": "stella:templates",
  "template-recipes": "stella:templates",
  templates: "stella:templates",
  "time-entries": "stella:billing_write",
  "time-timers": "stella:billing_write",
  // Presigned-upload coordination (presign / finalize / abort). One domain,
  // three upload purposes with different underlying permissions
  // (entity:create, entity:update, agentSkill:create), so the domain takes the
  // workspace write bucket and `authorizeUploadPurpose` re-checks the exact
  // per-purpose permission inside the handler. Deliberately NOT
  // `stella:skills`, which would let a skills-only consent presign an entity
  // write. The converse is closed at invoke: the purpose an upload carries adds
  // its own required scope and permission (`mcp/upload-purpose-gate.ts`), so a
  // workspace write consent alone cannot presign or finalize a skill pack.
  uploads: "stella:matters_write",
  usage: "stella:read",
  "view-templates": "stella:matters_write",
  views: "stella:matters_write",
  "work-obligations": "stella:matters_write",
  matters: "stella:matters_write",
};

/**
 * Domains deliberately acknowledged as having no fitting existing scope. Empty:
 * every catalog domain maps to an existing scope. An entry here is reported by
 * the export (so the gap is visible) and its handlers are omitted from the
 * catalog rather than assigned an invented scope.
 */
const UNMAPPED_DOMAINS: ReadonlySet<string> = new Set<string>();

/**
 * Strictness tiers for the covered-tool scope check (see
 * `compareScopeStrictness`). Scopes are independent OAuth grants, so this
 * ordering is a reviewed export-time decision, not a server-side hierarchy:
 * search < read < the per-domain write/admin-read consents < admin_write.
 * Distinct scopes sharing a tier (e.g. matters_write vs documents_write) are
 * incomparable: an entry whose covering tool sits at the same tier under a
 * different scope fails the export until pinned in ENTRY_SCOPE_OVERRIDES.
 */
const SCOPE_STRICTNESS: Record<string, number> = {
  "stella:account_export_read": 2,
  "stella:account_export_write": 3,
  "stella:organization_create": 3,
  "stella:search": 0,
  "stella:read": 1,
  "stella:onboarding": 2,
  "stella:templates": 2,
  "stella:contacts_write": 2,
  "stella:documents_write": 2,
  "stella:matters_write": 2,
  "stella:chat": 2,
  "stella:memory_write": 3,
  "stella:knowledge_write": 2,
  "stella:billing_write": 2,
  "stella:skills": 2,
  "stella:external_mcps": 2,
  "stella:feedback": 2,
  "stella:admin_read": 2,
  "stella:admin_write": 3,
};

/**
 * Per-entry scope pins. `tool`/`covered` pins resolve entries whose covering
 * tool's scope is incomparable with their domain scope (same strictness tier,
 * different consent family); capability pins cover exceptional endpoints that
 * belong to a stricter consent family than the rest of their route domain.
 * Tool-backed pins are still checked against the covering tool, so a pin cannot
 * under-claim. Most current entries back `save_document` / `delete_document` /
 * `set_field_value`.
 * (stella:documents_write) from domains mapped to stella:matters_write: the
 * capability is the same operation as the tool, so the generic path demands
 * the same consent.
 */
const ENTRY_SCOPE_OVERRIDES: Record<string, string> = {
  // The same consent its MCP tool demands.
  "soft-law.search": "stella:search",
  "legislation.matter-links.batch.create": "stella:matters_write",
  "legislation.matter-links.create": "stella:matters_write",
  "legislation.matter-links.delete": "stella:matters_write",
  // Creating an organization is an account-level grant, not an administrative
  // write inside the caller's current organization.
  "organizations.create": "stella:organization_create",
  "memories.create": "stella:memory_write",
  "memories.update": "stella:memory_write",
  // Document writes that reach storage through helpers shared with other
  // entity kinds, so WRITE_PRIMITIVE_SCOPES cannot see them from the handler's
  // imports; the direct callers of document primitives need no pin.
  "entities.create": "stella:documents_write",
  "entities.folder-from-selection.create": "stella:documents_write",
  "entities.blank-document.create": "stella:documents_write",
  "entities.delete": "stella:documents_write",
  "entities.versions.delete": "stella:documents_write",
  "entities.move": "stella:documents_write",
  "entities.rename": "stella:documents_write",
  "entities.versions.restore": "stella:documents_write",
  "entities.versions.description.update": "stella:documents_write",
  "entities.versions.label.update": "stella:documents_write",
  "entities.upload": "stella:documents_write",
  "fields.upsert": "stella:documents_write",
  // Creates a translated document from a queued run; the document write
  // happens in the worker, out of sight of the handler's imports.
  "document-translations.runs.create": "stella:documents_write",
  // Filling is template-domain work, but this endpoint persists a new matter
  // entity and is covered by save_filled_template. Generic invocation must
  // therefore require the same document-write consent as the named tool.
  "templates.fills.create": "stella:documents_write",
};

/**
 * Consents a capability requires on top of its scope. For endpoints that copy
 * whole entity trees, which may hold documents alongside tasks, links, and
 * messages: they keep the matters consent their domain gives them and also
 * spend the documents consent, so neither a matters-only nor a documents-only
 * credential reaches them.
 */
const ENTRY_ADDITIONAL_SCOPES: Record<string, readonly string[]> = {
  "entities.copy": ["stella:documents_write"],
  "entities.duplicate": ["stella:documents_write"],
};

/** Retain independent domain consent alongside entry and tool consents. */
const withEntryAdditionalScopes = ({
  additionalScopes,
  domainWriteScope,
  id,
  isRead,
  scope,
  uses,
}: {
  additionalScopes: readonly string[];
  domainWriteScope: string;
  id: string;
  isRead: boolean;
  scope: string;
  uses: Set<string>;
}): readonly string[] => {
  const scopes = new Set(additionalScopes);
  const extraScopes = Object.hasOwn(ENTRY_ADDITIONAL_SCOPES, id)
    ? ENTRY_ADDITIONAL_SCOPES[id]
    : undefined;
  if (extraScopes !== undefined) {
    uses.add(id);
    for (const extraScope of extraScopes) {
      scopes.add(extraScope);
    }
  }
  // A document writer adds consent to a list mutation; it cannot replace
  // the list's own consent, including when the endpoint has a scope pin.
  if (!isRead && deriveDomain(id) === "lists") {
    scopes.add(domainWriteScope);
  }
  scopes.delete(scope);
  return [...scopes];
};

/**
 * Handler-scope kind for capabilities whose file mixes safe-handler factories,
 * so the export cannot attribute the kind from the file's single factory. Empty:
 * no handler file currently mixes factory kinds. A file that starts mixing them
 * fails the export until the ambiguous export is pinned here.
 */
const HANDLER_KIND_OVERRIDES: Record<string, HandlerKind> = {};

/**
 * Reviewed opt-outs from the delete/remove name heuristic (see
 * `isDestructiveName`): capabilities whose final id segment starts with
 * delete/remove but that destroy nothing. Kept tight by a stale-entry check (an
 * entry the heuristic would not have escalated fails the export).
 *
 * - `invoices.entries.remove`: unlinks time entries/expenses from an invoice
 *   (`invoiceId: null`); the entries survive and return to the unbilled pool.
 */
const DESTRUCTIVE_NAME_OPT_OUTS: ReadonlySet<string> = new Set([
  "invoices.entries.remove",
]);

/**
 * Files with `capability`-annotated endpoints defined INLINE in route files
 * (mounted directly in a route table, never exported as `{ config, handler }`).
 * These are known catalog GAPS: an inline endpoint cannot be enumerated, so its
 * capability is not projected into the catalog (nor invokable through the
 * generic path) until the handler is refactored into an endpoint module. Counts
 * are exact, so a NEW inline capability disposition fails the export instead of
 * silently vanishing from the catalog; shrink an entry when its file is
 * refactored. Companion to the coverage guard's INLINE_ENDPOINT_ALLOWLIST.
 */
const INLINE_CAPABILITY_ALLOWLIST: Record<string, number> = {};

/**
 * Waivers for capability endpoints mounted under a route middleware the
 * capability executors do not run (see `checkCapabilityRouteGates`). Each entry
 * is a reviewed decision that the gate is also enforced on the capability path
 * (id -> justification), or the export fails on the hit. A budget, a
 * deployment-feature gate over the entry's own `feature` flag and a
 * feature-access gate over the config's own `featureAccess` need no waiver.
 */
const ROUTE_GATE_WAIVERS: Record<string, string> = {};

/**
 * Deployment feature flag per capability domain, mirroring the `feature` field
 * on static tools so the generic invoke path honors the same deployment gates
 * as the advertised tool list (list_capabilities hides, describe/invoke refuse
 * with `feature_disabled`). An entry's flag resolves as: the covering tool's
 * `feature` (mechanical, for tool/covered dispositions) else this table.
 *
 * Seeded from the sweep of feature-tagged static tools and server-enforced
 * route gates:
 *  - FEATURE_TIME_BILLING gates the billing tool family (list/save/delete
 *    time entries, resolve_rate, list_invoices) and the billing app routes;
 *    the whole billing capability surface (time-entries, rates, invoices,
 *    expenses, billing-codes, and the invoicing configuration: seller
 *    profiles, number series, VAT rates) rides the same flag.
 *  - FEATURE_PUBLIC_LAW gates the public legal-corpus surface (search_case_law,
 *    read_case_law_decision, the legislation corpus tools search_legislation,
 *    read_statute, read_statute_provisions and read_provision_history, the BOE
 *    connector search_boe_legislation, and the public case-law routes);
 *    legislation and case-law capabilities (corpus analysis, matter-links into
 *    corpus decisions, ingestion admin) are corpus-backed.
 *  - FEATURE_USAGE gates only `get_usage` (tool disposition; inherited
 *    mechanically, no capability-disposition entries), so `usage` needs no row.
 * Flags read only by the web build gate UI routes, not any API surface (their
 * REST routes mount unconditionally), so
 * they are deliberately NOT applied here: invoke stays exactly as gated as the
 * REST + static-tool surface, no stricter.
 *
 * Guards: every value must be a FEATURE_* key of the API env (checked at
 * export time against the real env object); a stale domain (no catalog
 * entries) fails the export; a domain whose
 * covering tools carry a feature but that is absent here (or that names a
 * different feature than an entry inherits) fails the export, so a new gated
 * tool family cannot leave its sibling capabilities un-gated.
 */
const DOMAIN_FEATURE: Record<string, string> = {
  "billing-codes": "FEATURE_TIME_BILLING",
  "case-law": "FEATURE_PUBLIC_LAW",
  expenses: "FEATURE_TIME_BILLING",
  invoices: "FEATURE_TIME_BILLING",
  "invoice-reports": "FEATURE_TIME_BILLING",
  "client-invoices": "FEATURE_TIME_BILLING",
  legislation: "FEATURE_PUBLIC_LAW",
  "soft-law": "FEATURE_PUBLIC_LAW",
  lists: "FEATURE_LEGAL_LISTS",
  memories: "FEATURE_AI_MEMORY",
  "number-series": "FEATURE_TIME_BILLING",
  rates: "FEATURE_TIME_BILLING",
  "saved-time-narratives": "FEATURE_TIME_BILLING",
  "seller-profiles": "FEATURE_TIME_BILLING",
  sharepoint: "FEATURE_SHAREPOINT",
  "template-packs": "FEATURE_TEMPLATE_PACKS",
  "time-entries": "FEATURE_TIME_BILLING",
  "time-timers": "FEATURE_TIME_BILLING",
  "vat-rates": "FEATURE_TIME_BILLING",
  "work-obligations": "FEATURE_GOVERNED_WORKFLOW",
};

type CapabilityMcp =
  | { type: "tool"; name: string }
  | { type: "covered"; by: string }
  | { type: "capability"; reason: string };

type CapabilityEntry = {
  id: string;
  /**
   * Prose from the handler config's `description`, written for the agent
   * deciding whether to call this capability. Carried verbatim into the
   * committed catalog; the CLI renders it as the generated command's
   * `--help` brief and MCP renders it in list/describe.
   * apps/api/scripts/capability-description-guard.ts fails a capability
   * without one.
   */
  description?: string;
  handlerKind: HandlerKind;
  access: "read" | "write";
  readClass?: McpReadClass;
  destructive: boolean;
  confirmation?: "required";
  idempotency?: { type: "replay" };
  consumesServices: CatalogServiceClassification;
  scope: string;
  accountScope?: string;
  /** Additional OAuth grants required by a compound covering tool. */
  additionalScopes?: readonly string[];
  /** API-owned finite transport deadline for this generated capability command. */
  requestTimeoutMs?: number;
  /** The route admits archived matters (`workspaceStatus: "active-or-archived"`). */
  allowsArchivedWorkspace?: true;
  /**
   * How this capability's payload crosses the generic JSON transport. Total and
   * always present: every entry states `{ type: "json" }` or names the concrete
   * file leg(s), the field carrying the bytes, whether that field is optional
   * (a fileless mode), and the alternative transport. The handler declares it;
   * the exporter cross-checks both legs against the live schema and the handler
   * source, so it can be neither absent nor stale.
   */
  transport: CapabilityTransport;
  /**
   * Deployment feature flag gating this capability: the covering tool's
   * `feature` (tool/covered dispositions), the DOMAIN_FEATURE table, or the
   * deployment flag of the handler's required feature-access declaration.
   * Consulted by list_capabilities/describe/invoke (see capability-feature.ts).
   */
  feature?: string;
  featureId?: string;
  featureAccess?: "required" | "conditional";
  permissions?: unknown;
  /**
   * The handler config's `body`/`params`/`query`, `$defs`-compacted: repeated
   * subschemas are hoisted into `$defs` and their occurrences replaced by
   * `#/$defs/...` refs. Consumers expand it with `expandSchemaDefs`, which
   * reproduces the config's schema exactly. Always present: an entry whose
   * schema cannot be compacted under MAX_CAPABILITY_SCHEMA_BYTES fails the
   * export.
   */
  inputSchema: CompactedCapabilityInputSchema;
  mcp: CapabilityMcp;
};

// Project the parsed exposure onto the catalog's `mcp` shape. Only `tool`,
// `covered`, and `capability` reach here (the caller skips every other type
// before building an entry); anything else is a programmer error.
const toCapabilityMcp = (exposure: ParsedExposure): CapabilityMcp => {
  if (exposure.type === "tool") {
    return { type: "tool", name: exposure.name };
  }
  if (exposure.type === "covered") {
    return { type: "covered", by: exposure.by };
  }
  if (exposure.type === "capability") {
    return { type: "capability", reason: exposure.reason };
  }
  return panic(
    `export-capability-catalog: unexpected exposure type "${exposure.type}" in catalog build`,
  );
};

const extractVerbs = (permissions: unknown): string[] => {
  if (!isRecord(permissions)) {
    return [];
  }
  const verbs: string[] = [];
  for (const actions of Object.values(permissions)) {
    if (!Array.isArray(actions)) {
      continue;
    }
    for (const action of actions) {
      if (typeof action === "string") {
        verbs.push(action);
      }
    }
  }
  return verbs;
};

/**
 * The handler config's tool-level `description`. A non-string or empty value is
 * reported as absent rather than emitted, so a malformed config shows up as a
 * gap in the description ledger instead of putting junk prose in front
 * of an agent.
 */
const readDescription = (
  config: Record<string, unknown>,
): string | undefined => {
  const description = config["description"];
  if (typeof description !== "string" || description.trim().length === 0) {
    return undefined;
  }
  return description;
};

type EntryScopeResult =
  { status: "resolved"; scope: string } | { status: "error"; message: string };

/**
 * Final scope for a `tool`/`covered` entry: the entry must never advertise a
 * weaker consent than the curated tool that backs it, or the generic capability
 * path would gate the same operation behind less consent than the tool. The
 * entry's access-resolved base scope (its read-tier scope for a read capability,
 * its write/consent scope for a write) is kept when it is at least as strict as
 * the covering tool's scope, the tool's scope is inherited when stricter, and an
 * incomparable/unknown pairing fails the export.
 */
const resolveEntryScopeAgainstTool = ({
  id,
  base,
  toolName,
  toolScope,
}: {
  id: string;
  base: string;
  toolName: string;
  toolScope: string | undefined;
}): EntryScopeResult => {
  if (toolScope === undefined) {
    return {
      status: "error",
      message: `capability "${id}" names covering tool "${toolName}", which is not in the static registry`,
    };
  }
  const comparison = compareScopeStrictness({
    first: base,
    second: toolScope,
    tiers: SCOPE_STRICTNESS,
  });
  if (comparison === "equal" || comparison === "first-stricter") {
    return { status: "resolved", scope: base };
  }
  if (comparison === "second-stricter") {
    return { status: "resolved", scope: toolScope };
  }
  return {
    status: "error",
    message: `capability "${id}" would advertise scope "${base}" weaker than (or ${comparison} with) covering tool "${toolName}"'s scope "${toolScope}"; pin the entry in ENTRY_SCOPE_OVERRIDES or extend SCOPE_STRICTNESS`,
  };
};

/**
 * A capability that calls a document-write primitive spends that primitive's
 * consent, whatever its route domain maps to. A scope derived from the domain
 * is raised to it; an explicit pin or covering tool that disagrees, a read
 * capability, or primitives needing different scopes fail the export instead
 * of being silently overridden.
 */
const resolveScopeAgainstPrimitives = ({
  derivedFromDomain,
  id,
  isRead,
  scope,
  source,
}: {
  derivedFromDomain: boolean;
  id: string;
  isRead: boolean;
  scope: string;
  source: string;
}): EntryScopeResult => {
  const primitiveScopes = [
    ...new Set(
      writePrimitivesImportedBy({
        primitives: WRITE_PRIMITIVE_SCOPES,
        source,
      }).map((primitive) => primitive.scope),
    ),
  ];
  const primitiveScope = primitiveScopes.at(0);
  if (primitiveScopes.length > 1) {
    return {
      status: "error",
      message: `capability "${id}" calls write primitives requiring different scopes (${primitiveScopes.join(", ")}); declare additionalScopes on a covering tool or split the endpoint`,
    };
  }
  if (primitiveScope === undefined || primitiveScope === scope) {
    return { status: "resolved", scope };
  }
  if (isRead) {
    return {
      status: "error",
      message: `capability "${id}" is read-only but calls a write primitive requiring "${primitiveScope}"; declare it a write`,
    };
  }
  if (!derivedFromDomain) {
    return {
      status: "error",
      message: `capability "${id}" resolves to "${scope}" but calls a write primitive requiring "${primitiveScope}" (WRITE_PRIMITIVE_SCOPES); fix the ENTRY_SCOPE_OVERRIDES pin or the covering tool's scope`,
    };
  }
  return { status: "resolved", scope: primitiveScope };
};

type BuildResult = {
  entries: CapabilityEntry[];
  /** Capability id to the mounted routes that serve it, as `METHOD /path`. */
  routesById: ReadonlyMap<string, readonly string[]>;
  dispatchRecords: CapabilityDispatchRecord[];
  errors: string[];
  /**
   * Tally of `internal`-disposition endpoints by their `reason`: permanent
   * reviewed waivers (auth/token plumbing, transport mechanics, ...) that never
   * enter the catalog. Fed to `serializeCoverageDoc` for the doc's "Waived
   * internal handlers" summary.
   */
  internalWaiverCounts: Record<string, number>;
};

/** Covering-tool name for a tool/covered exposure; undefined otherwise. */
const coveringToolOf = (exposure: ParsedExposure): string | undefined => {
  if (exposure.type === "tool") {
    return exposure.name;
  }
  if (exposure.type === "covered") {
    return exposure.by;
  }
  return undefined;
};

const serviceConsumptionOf = (
  exposure: Extract<
    ParsedExposure,
    { type: "capability" | "tool" | "covered" }
  >,
  toolServicesByName: ReadonlyMap<string, boolean>,
): ServiceClassification => {
  let toolName: string;
  switch (exposure.type) {
    case "capability":
      return exposure.consumesServices;
    case "tool":
      toolName = exposure.name;
      break;
    case "covered":
      toolName = exposure.by;
      break;
    default:
      exposure satisfies never;
      return panic("Unhandled capability exposure");
  }
  return (
    toolServicesByName.get(toolName) ??
    panic(`Missing service classification for covering tool ${toolName}`)
  );
};

type ResolveReadClassificationOptions = {
  id: string;
  access: "read" | "write";
  exposure: Extract<
    ParsedExposure,
    { type: "capability" | "tool" | "covered" }
  >;
  toolReadClassesByName: ReadonlyMap<string, McpToolDefinition["readClass"]>;
};

/** Resolve read ownership before projecting the generated transport contract. */
const resolveReadClassification = ({
  id,
  access,
  exposure,
  toolReadClassesByName,
}: ResolveReadClassificationOptions) => {
  if (access === "write") {
    return undefined;
  }
  if (exposure.readClass !== undefined) {
    return exposure.readClass;
  }
  if (exposure.type === "capability") {
    return panic(`Missing read classification for capability ${id}`);
  }
  const covering = exposure.type === "tool" ? exposure.name : exposure.by;
  const classification = toolReadClassesByName.get(covering);
  if (classification === undefined || typeof classification === "function") {
    return panic(`Missing static read classification for capability ${id}`);
  }
  return classification;
};

type BuildCatalogEntryOptions = {
  id: string;
  /** Handler config's `description`, absent when the handler declares none. */
  description: string | undefined;
  kind: HandlerKind;
  access: { access: "read" | "write"; destructive: boolean };
  consumesServices: ServiceClassification;
  readClass: McpReadClass | undefined;
  scope: string;
  accountScope: string | undefined;
  additionalScopes: readonly string[];
  requestTimeoutMs: number | undefined;
  idempotency: { type: "replay" } | undefined;
  hasPermissions: boolean;
  permissions: unknown;
  /**
   * The `$defs`-compacted input schema: what the entry carries. The live
   * pre-compaction shape is read at the call site, where the transport is
   * derived and cross-checked against it.
   */
  compactedInputSchema: CompactedCapabilityInputSchema;
  exposure: ParsedExposure;
  feature: string | undefined;
  featureAccess:
    { featureId: string; type: "required" | "conditional" } | undefined;
  /** Declared transport, already cross-checked against the live schema. */
  transport: CapabilityTransport;
  /** The route admits archived matters (`workspaceStatus: "active-or-archived"`). */
  allowsArchivedWorkspace: boolean;
};

/**
 * Assemble one catalog entry from its resolved pieces. `transport` is emitted on
 * every entry (the field is total, so a consumer never has to read an absence as
 * a decision), and it is derived from the LIVE schema, which is the same shape
 * the compacted one expands to. The remaining optional flags stay
 * omitted-when-false so the compact snapshot does not grow a column of `false`s.
 */
const buildCatalogEntry = ({
  id,
  description,
  kind,
  access,
  consumesServices,
  readClass,
  scope,
  additionalScopes,
  accountScope,
  requestTimeoutMs,
  idempotency,
  hasPermissions,
  permissions,
  compactedInputSchema,
  exposure,
  feature,
  featureAccess,
  transport,
  allowsArchivedWorkspace,
}: BuildCatalogEntryOptions): CapabilityEntry => ({
  id,
  ...(description === undefined ? {} : { description }),
  handlerKind: kind,
  access: access.access,
  ...(readClass === undefined ? {} : { readClass }),
  destructive: access.destructive,
  ...(exposure.type === "capability" && exposure.confirmation === "required"
    ? { confirmation: exposure.confirmation }
    : {}),
  consumesServices:
    typeof consumesServices === "function"
      ? VALIDATED_INPUT_SERVICE_CLASSIFICATION
      : consumesServices,
  scope,
  ...(accountScope === undefined ? {} : { accountScope }),
  ...(additionalScopes.length === 0 ? {} : { additionalScopes }),
  ...(requestTimeoutMs === undefined ? {} : { requestTimeoutMs }),
  ...(idempotency === undefined ? {} : { idempotency }),
  ...(allowsArchivedWorkspace
    ? { allowsArchivedWorkspace: true as const }
    : {}),
  transport,
  ...(feature === undefined ? {} : { feature }),
  ...(featureAccess === undefined
    ? {}
    : {
        featureId: featureAccess.featureId,
        featureAccess: featureAccess.type,
      }),
  ...(hasPermissions ? { permissions } : {}),
  inputSchema: compactedInputSchema,
  mcp: toCapabilityMcp(exposure),
});

/**
 * `$defs`-compact one capability's input schema, with the two invariants that
 * make the compacted artifact trustworthy checked on the spot:
 *
 *  1. LOSSLESS: re-expanding the compacted schema must reproduce the source
 *     original JSON serialization byte for byte, preserving key and array
 *     order. This stops a compacted
 *     schema from ever describing a different input set than the handler
 *     validates — a widened schema would accept input the handler rejects, a
 *     narrowed one would make the CLI reject input the handler accepts.
 *  2. UNDER THE CAP: compaction is what brought the recursive view/condition
 *     schemas under MAX_CAPABILITY_SCHEMA_BYTES. An entry still over it fails
 *     the export instead of shipping as an opaque, flagless capability.
 *
 * Both failures are pushed onto `errors`, so the export reports every offender
 * at once and writes nothing. The uncompacted schema is returned in that case
 * purely so the remaining guards can keep running over a well-typed entry.
 */
const compactInputSchemaGuarded = ({
  errors,
  id,
  inputSchema,
}: {
  errors: string[];
  id: string;
  inputSchema: CapabilityInputSchema;
}): CompactedCapabilityInputSchema => {
  const compaction = compactSchemaDefs(inputSchema);
  if (compaction.status === "unsupported") {
    errors.push(
      `capability "${id}": input schema cannot be $defs-compacted: ${compaction.reason}`,
    );
    return inputSchema;
  }
  const compacted = compaction.inputSchema;
  const expanded = expandSchemaDefs(compacted);
  if (
    expanded === null ||
    JSON.stringify(expanded) !== JSON.stringify(inputSchema)
  ) {
    errors.push(
      `capability "${id}": expanding the $defs-compacted input schema did not reproduce the source schema. The compacted snapshot would describe a different input set than the handler validates; fix compact-schema-defs.ts / expand-schema-defs.ts, never ship the mismatch`,
    );
    return inputSchema;
  }
  const bytes = inputSchemaByteSize(compacted);
  if (bytes > MAX_CAPABILITY_SCHEMA_BYTES) {
    errors.push(
      `capability "${id}": input schema is ${bytes} bytes after $defs compaction, over the ${MAX_CAPABILITY_SCHEMA_BYTES}-byte cap. Shrink the handler's schema (factor the repeated shape into one reusable valibot schema) or improve compaction; the cap is not the thing to raise`,
    );
    return compacted;
  }
  return compacted;
};

/**
 * Class guards over the built catalog entries. Each returns reviewer-actionable
 * messages (empty when clean) that fail the export:
 *  - context-fidelity: a handler reaching for un-honorable request/response
 *    context must be waived;
 *  - file-response (fix-6): a handler returning a file/stream Response must be
 *    flagged (refused at invoke);
 *  - route-gate (fix-2): every middleware on a capability's mounted routes is
 *    either reproduced by the capability executors or waived with a reason.
 */
const collectClassGuardErrors = ({
  entries,
  entrySources,
  entryDefinitions,
  routes,
  classifyRouteGate,
  toolFeatureByName,
}: {
  entries: readonly CapabilityEntry[];
  entrySources: readonly { id: string; source: string }[];
  entryDefinitions: ReadonlyMap<string, object>;
  routes: readonly RouteEntry[];
  classifyRouteGate: (middleware: Middleware) => RouteGate;
  toolFeatureByName: ReadonlyMap<string, string>;
}): string[] => {
  const errors: string[] = [];

  // Read-scope guard: a READ capability must never require a write-only scope,
  // or a read-only credential (`stella:read` / `stella:admin_read`) could not
  // invoke it. The access-keyed resolver above already downgrades reads to their
  // domain read tier, so this can only fire if that resolver is later broken —
  // which is exactly when it must fail the export. The catalog is derived,
  // never committed, so no hand-edited copy can bypass this.
  for (const entry of entries) {
    if (entry.access === "read" && WRITE_ONLY_SCOPES.has(entry.scope)) {
      errors.push(
        `read capability "${entry.id}" resolves to write-only scope "${entry.scope}"; a read-only credential could never invoke it. A read must resolve to its domain read scope (see readScopeForDomainScope): fix DOMAIN_SCOPE / the access-keyed scope resolver, do not pin a write scope onto a read`,
      );
    }
  }

  const fidelity = scanContextFidelity({
    entries: entrySources,
    waivedIds: new Set(CONTEXT_FIDELITY_WAIVERS.keys()),
  });
  for (const { id, features } of fidelity.violations) {
    errors.push(
      `context-fidelity: capability "${id}" uses un-honorable context feature(s) [${features.join(", ")}] the generic invoke path cannot honor. Refactor the handler to return a plain payload, or add "${id}" to CONTEXT_FIDELITY_WAIVERS with a justification (it will then be refused at invoke)`,
    );
  }
  for (const id of fidelity.staleWaivers) {
    errors.push(
      `stale CONTEXT_FIDELITY_WAIVERS entry "${id}": its handler no longer uses an un-honorable context feature (remove it)`,
    );
  }

  const fileResponses = scanFileResponseReturns({
    entries: entrySources,
    flaggedIds: new Set(
      entries
        .filter((entry) => transportFileResponse(entry.transport) !== undefined)
        .map((entry) => entry.id),
    ),
  });
  for (const id of fileResponses.violations) {
    errors.push(
      `file-response: capability "${id}" returns a web Response or raw binary payload on success, which the generic invoke path cannot serialize. Declare a file-response (or file-both) transport on its handler config, naming the media types it produces and the alternative transport, or refactor the handler to return a structured payload`,
    );
  }
  for (const id of fileResponses.staleFlags) {
    errors.push(
      `stale file-response transport on "${id}": its handler no longer constructs a file-like value, so the response leg of its transport declaration is a lie (remove it)`,
    );
  }

  const routeGates = checkCapabilityRouteGates({
    capabilities: entries.flatMap((entry) => {
      const definition = entryDefinitions.get(entry.id);
      return definition === undefined
        ? []
        : [
            {
              id: entry.id,
              definition,
              feature: entry.feature,
              featureId: entry.featureId,
            },
          ];
    }),
    routes,
    classify: classifyRouteGate,
    waivedIds: new Set(Object.keys(ROUTE_GATE_WAIVERS)),
  });
  for (const { id, method, path: routePath, reason } of routeGates.violations) {
    errors.push(
      `route-gate: capability "${id}" is mounted at ${method} ${routePath} behind ${reason}, which capability executors bypass. Declare the gate in the handler config (featureAccess, or the entry's feature flag), or add "${id}" to ROUTE_GATE_WAIVERS with a justification`,
    );
  }
  for (const id of routeGates.unmounted) {
    errors.push(
      `route-gate: capability "${id}" is not mounted on any route; mount its definition in apps/api/src/api-routes.ts (capabilities run the same definition REST serves)`,
    );
  }
  for (const id of routeGates.staleWaivers) {
    errors.push(
      `stale ROUTE_GATE_WAIVERS entry "${id}": every gate on its routes is reproduced on the capability path (remove it)`,
    );
  }

  // Feature-gate coherence: DOMAIN_FEATURE must stay in lockstep with the
  // covering tools' feature tags so a gated tool family can never leave its
  // sibling capability-disposition entries un-gated (or gated differently).
  const presentDomains = new Set(
    entries.map((entry) => deriveDomain(entry.id)),
  );
  for (const domain of Object.keys(DOMAIN_FEATURE)) {
    if (!presentDomains.has(domain)) {
      errors.push(
        `stale DOMAIN_FEATURE entry "${domain}": no catalog capability is in that domain (remove it)`,
      );
    }
  }
  const inheritedByDomain = new Map<string, Set<string>>();
  const capabilityDispositionDomains = new Set<string>();
  for (const entry of entries) {
    const domain = deriveDomain(entry.id);
    if (entry.mcp.type === "capability") {
      capabilityDispositionDomains.add(domain);
      continue;
    }
    const covering = entry.mcp.type === "tool" ? entry.mcp.name : entry.mcp.by;
    const inherited = toolFeatureByName.get(covering);
    if (inherited !== undefined) {
      const set = inheritedByDomain.get(domain) ?? new Set();
      set.add(inherited);
      inheritedByDomain.set(domain, set);
    }
  }
  for (const [domain, inherited] of inheritedByDomain) {
    const tableFeature = DOMAIN_FEATURE[domain];
    for (const feature of inherited) {
      if (tableFeature !== undefined && tableFeature !== feature) {
        errors.push(
          `DOMAIN_FEATURE["${domain}"] = "${tableFeature}" conflicts with covering-tool feature "${feature}" inherited by the domain's tool/covered entries; align them`,
        );
      }
    }
    if (
      tableFeature === undefined &&
      capabilityDispositionDomains.has(domain)
    ) {
      errors.push(
        `domain "${domain}" inherits covering-tool feature(s) [${[...inherited].join(", ")}] but has capability-disposition entries and no DOMAIN_FEATURE row; add one so the whole domain is gated consistently`,
      );
    }
  }
  return errors;
};

const readFeatureDeclarationSources = ({
  generating,
}: {
  generating: boolean;
}) => {
  const featureSources = new Map<string, string>();
  for (const file of new Bun.Glob(
    "apps/api/{src,scripts}/**/*.{ts,tsx}",
  ).scanSync({ cwd: REPO_ROOT, onlyFiles: true })) {
    const repoFile = toPosixPath(file);
    if (
      /\.(?:test|spec)\.tsx?$/u.test(repoFile) ||
      repoFile.includes("/tests/")
    ) {
      continue;
    }
    featureSources.set(
      repoFile,
      readFileSync(path.join(REPO_ROOT, repoFile), "utf-8"),
    );
  }
  return generating ? withoutPreviousRuntime(featureSources) : featureSources;
};

type GeneratedFeatureDeclarationOptions = Parameters<
  typeof assertFeatureAccessDeclarations
>[0] & {
  dispatchRecords: readonly CapabilityDispatchRecord[];
  invoiceManagementFiles: ReadonlySet<string>;
};

/** Validate emitted dispatch entries rather than previously generated shards. */
const validateGeneratedFeatureDeclarations = ({
  registry,
  endpoints,
  sources: sourceModules,
  dispatchRecords,
  invoiceManagementFiles,
  summaryStore,
}: GeneratedFeatureDeclarationOptions): void => {
  const sources = new Map(sourceModules);
  for (const file of sources.keys()) {
    if (
      relativePathWithin({
        root: "apps/api/src/mcp/generated/capability-dispatch",
        file,
      }) !== undefined
    ) {
      sources.delete(file);
    }
  }
  sources.set(
    "apps/api/src/mcp/generated/capability-dispatch.ts",
    serializeDispatchModule(dispatchRecords),
  );
  assertFeatureAccessDeclarations({
    registry,
    endpoints,
    sources,
    invoiceManagementFiles,
    summaryStore,
  });
};

const buildCatalog = async (
  summaryStore?: ModuleSummaryStore,
): Promise<BuildResult> => {
  const { endpoints, files, importErrors } = await discoverSafeHandlers();
  const errors: string[] = [];
  const featureSources = readFeatureDeclarationSources({
    generating: summaryStore !== undefined,
  });
  const { invoiceSendManagementRoute } =
    await import("../src/handlers/invoices/routes");
  const { classifyRouteGate: classifyManagementGate } =
    await import("../src/lib/route-gates");
  const invoiceManagementFiles = new Set(
    reviewedInvoiceManagementEndpoints({
      routes: invoiceSendManagementRoute,
      endpoints,
      classify: classifyManagementGate,
    }).map(({ file }) => file),
  );

  for (const { id, message } of importErrors) {
    errors.push(`import failed: ${id}: ${message}`);
  }

  // Covering-tool scopes for the under-claim check. Imported dynamically after
  // discovery so `setup-env` has already seeded the API env defaults the module
  // graph validates at load (same ordering as the coverage guard).
  const { DEFAULT_MCP_TOOL_DEFINITIONS: narrowToolDefinitions } =
    await import("../src/mcp/static-tool-definitions");
  const toolDefinitions: readonly McpToolDefinition[] = narrowToolDefinitions;
  const toolReadClassesByName = new Map(
    toolDefinitions.map((tool) => [tool.name, tool.readClass]),
  );
  const toolServicesByName = new Map(
    toolDefinitions.map((tool) => [tool.name, tool.consumesServices]),
  );
  const toolScopeByName = new Map<string, string>(
    toolDefinitions.map((tool) => [tool.name, tool.scope]),
  );
  const toolAdditionalScopesByName = new Map<string, readonly string[]>(
    toolDefinitions.map((tool) => [tool.name, tool.additionalScopes ?? []]),
  );
  // Covering-tool feature flags: a tool/covered entry inherits its covering
  // tool's deployment gate mechanically (see DOMAIN_FEATURE for the rest).
  const toolFeatureByName = new Map<string, string>(
    narrowToolDefinitions.flatMap((tool) => {
      const feature = Reflect.get(tool, "feature");
      return typeof feature === "string" ? [[tool.name, feature] as const] : [];
    }),
  );
  // DOMAIN_FEATURE values are plain strings (the DeploymentFeatureFlag key-of-env
  // type collapses outside the app tsconfig), so validate every flag against
  // the REAL deployment env at export time: a typo'd or removed flag fails the
  // build here instead of silently fail-closing every entry at runtime.
  const { env } = await import("../src/env");
  for (const [domain, flag] of Object.entries(DOMAIN_FEATURE)) {
    if (!flag.startsWith("FEATURE_") || !Object.hasOwn(env, flag)) {
      errors.push(
        `DOMAIN_FEATURE["${domain}"] names "${flag}", which is not a FEATURE_* key of the API env; fix the flag name`,
      );
    }
  }

  const kindsByFile = new Map(files.map((file) => [file.id, file.kinds]));
  const sourceByFile = new Map(files.map((file) => [file.id, file.source]));
  const entries: CapabilityEntry[] = [];
  const dispatchRecords: CapabilityDispatchRecord[] = [];
  const entrySources: { id: string; source: string }[] = [];
  const entryDefinitions = new Map<string, object>();
  const idToFile = new Map<string, string>();
  const presentDomains = new Set<string>();
  const kindOverrideUses: string[] = [];
  const optOutUses = new Set<string>();
  const scopeOverrideUses = new Set<string>();
  const additionalScopeUses = new Set<string>();

  // Enumerable `capability` endpoints per file, for the inline-capability
  // invariant: any textual `capability` disposition beyond these is an inline
  // endpoint the catalog cannot see.
  const enumerableCapabilityByFile = new Map<string, number>();
  for (const endpoint of endpoints) {
    if (endpoint.exposure.type !== "capability") {
      continue;
    }
    enumerableCapabilityByFile.set(
      endpoint.file,
      (enumerableCapabilityByFile.get(endpoint.file) ?? 0) + 1,
    );
  }
  const inlineMismatches = findInlineCapabilityMismatches({
    files: files.map(({ id, source }) => ({
      id,
      source,
      enumerableCapabilityCount: enumerableCapabilityByFile.get(id) ?? 0,
    })),
    allowlist: INLINE_CAPABILITY_ALLOWLIST,
  });
  for (const { id, inlineCount, allowed } of inlineMismatches) {
    errors.push(
      `inline capability endpoints in ${id}: ${inlineCount} inline \`capability\` disposition(s) but ${allowed} allowlisted. Inline endpoints cannot be projected into the catalog; refactor them into \`{ config, handler }\` endpoint modules (or, for the pre-existing pinned gaps only, update INLINE_CAPABILITY_ALLOWLIST)`,
    );
  }
  // Permanent `internal` waivers, tallied by reason for the coverage doc's
  // summary section. These endpoints never enter `entries` (the main loop
  // below only admits tool/covered/capability dispositions).
  const internalWaiverCountMap = new Map<string, number>();
  for (const endpoint of endpoints) {
    if (endpoint.exposure.type !== "internal") {
      continue;
    }
    const { reason } = endpoint.exposure;
    internalWaiverCountMap.set(
      reason,
      (internalWaiverCountMap.get(reason) ?? 0) + 1,
    );
  }
  const internalWaiverCounts = Object.fromEntries(internalWaiverCountMap);

  const discoveredFiles = new Set(files.map(({ id }) => id));
  for (const id of Object.keys(INLINE_CAPABILITY_ALLOWLIST)) {
    if (!discoveredFiles.has(id)) {
      errors.push(
        `stale INLINE_CAPABILITY_ALLOWLIST entry "${id}": file no longer discovered (remove it so it cannot admit future inline capabilities)`,
      );
    }
  }

  const readDeclaredMetadata = (
    endpoint: (typeof endpoints)[number],
    id: string,
  ) => {
    const accountScopeValue = endpoint.config["accountScope"];
    const accountScope =
      typeof accountScopeValue === "string" ? accountScopeValue : undefined;
    if (accountScopeValue !== undefined && accountScope === undefined) {
      errors.push(
        `capability "${id}" declares invalid accountScope; expected an OAuth scope`,
      );
      return undefined;
    }
    const requestTimeoutValue = endpoint.config["requestTimeoutMs"];
    const requestTimeoutMs =
      typeof requestTimeoutValue === "number" &&
      Number.isInteger(requestTimeoutValue) &&
      requestTimeoutValue > 0
        ? requestTimeoutValue
        : undefined;
    if (requestTimeoutValue !== undefined && requestTimeoutMs === undefined) {
      errors.push(
        `capability "${id}" declares invalid requestTimeoutMs; expected a positive integer`,
      );
      return undefined;
    }
    // Declared access describes side effects, independently of permission gates.
    // Inference only proposes; the affirmation guard below requires explicit reads.
    const declaredAccessValue = endpoint.config["access"];
    const declaredAccess =
      declaredAccessValue === "read" || declaredAccessValue === "write"
        ? declaredAccessValue
        : undefined;
    if (declaredAccessValue !== undefined && declaredAccess === undefined) {
      errors.push(
        `capability "${id}" declares invalid access ${JSON.stringify(declaredAccessValue)}; expected "read" or "write"`,
      );
    }
    const declaredIdempotency = endpoint.config["idempotency"];
    const idempotency =
      isRecord(declaredIdempotency) && declaredIdempotency["type"] === "replay"
        ? { type: "replay" as const }
        : undefined;
    if (declaredIdempotency !== undefined && idempotency === undefined) {
      errors.push(`capability "${id}" declares invalid idempotency policy`);
      return undefined;
    }
    return {
      requestTimeoutMs,
      declaredAccess,
      accountScope,
      idempotency,
    } as const;
  };

  /** Compile one discovered handler into its catalog and dispatch projections. */
  const projectEndpoint = (endpoint: (typeof endpoints)[number]): void => {
    if (
      endpoint.exposure.type !== "tool" &&
      endpoint.exposure.type !== "covered" &&
      endpoint.exposure.type !== "capability"
    ) {
      return;
    }
    const id = deriveCapabilityId({
      file: endpoint.file,
      exportName: endpoint.exportName,
    });
    if (!isWellFormedCapabilityId(id)) {
      // Capability ids are public (CLI command paths, capability executors
      // arguments), so an id segment must never be an internal identifier. The
      // only way to produce a non-kebab segment is a NAMED export, whose TS
      // identifier gets suffixed onto the path-derived id.
      errors.push(
        `malformed capability id "${id}" from ${endpoint.file}: every \`.\`-separated segment must be lowercase kebab-case (${CAPABILITY_ID_SEGMENT_PATTERN.source}). Capability ids are public, so give this endpoint its own kebab-case-named file and export it as the file's DEFAULT export instead of a named one`,
      );
      return;
    }
    if (!isAllowedActionVerb(id)) {
      // The final id segment is the PUBLIC action verb (`stella contacts list`,
      // `read_capability contacts.list`). Keeping it inside a small canonical
      // set plus a reviewed domain list is what stops the surface drifting back
      // into synonym soup (`read` vs `list` vs `get` for the same shape).
      errors.push(
        `non-conforming action verb "${deriveActionVerb(id)}" in capability id "${id}" from ${endpoint.file}: the final id segment must be one of ${CANONICAL_ACTION_VERBS.join(", ")}, or a single-word entry in DOMAIN_ACTION_VERBS. Rename the handler file to a canonical verb, or split a compound verb into a nested resource directory (\`clauses/categories/create.ts\` over \`clauses/categories-create.ts\`)`,
      );
      return;
    }
    const existing = idToFile.get(id);
    if (existing !== undefined) {
      errors.push(
        `duplicate capability id "${id}" from ${existing} and ${endpoint.file}`,
      );
      return;
    }
    idToFile.set(id, endpoint.file);

    const domain = deriveDomain(id);
    presentDomains.add(domain);

    const kinds = kindsByFile.get(endpoint.file) ?? [];
    const kindResolution = resolveHandlerKind({
      id,
      kinds,
      overrides: HANDLER_KIND_OVERRIDES,
    });
    if (id in HANDLER_KIND_OVERRIDES) {
      kindOverrideUses.push(id);
    }

    const permissions = endpoint.config["permissions"];
    const hasPermissions = "permissions" in endpoint.config;
    const metadata = readDeclaredMetadata(endpoint, id);
    if (metadata === undefined) {
      return;
    }
    const { requestTimeoutMs, declaredAccess, accountScope, idempotency } =
      metadata;
    const verbs = extractVerbs(permissions);
    const inferredAccess = resolveAccess({
      id,
      verbs,
      hasPermissions,
      overrides: {},
      destructiveNameOptOuts: DESTRUCTIVE_NAME_OPT_OUTS,
    });
    const accessResolution: AccessResolution =
      declaredAccess === undefined
        ? inferredAccess
        : {
            status: "resolved",
            access: declaredAccess,
            destructive:
              !DESTRUCTIVE_NAME_OPT_OUTS.has(id) && isDestructiveName(id),
          };
    // Affirmation guard: a read resolves to a `stella:read`-reachable scope, so
    // it must be an explicit, reviewed decision — never an inference. An
    // inferred read (no `access` on the config) fails the export until someone
    // affirms it read or corrects it to write.
    if (
      accessResolution.status === "resolved" &&
      accessResolution.access === "read" &&
      declaredAccess !== "read"
    ) {
      errors.push(
        `capability "${id}" resolves to a read scope by inference, not affirmation. A read scope is reachable with stella:read consent, so it must be a reviewed decision: declare access: "read" on the handler config if it is a pure read, or access: "write" if it mutates (a DB write, an AI generation, a job enqueue).`,
      );
    }

    if (
      DESTRUCTIVE_NAME_OPT_OUTS.has(id) &&
      accessResolution.status === "resolved" &&
      isDestructiveName(id) &&
      !accessResolution.destructive
    ) {
      // The opt-out changed the outcome (the name heuristic would have
      // escalated, and the verbs did not already make it destructive).
      optOutUses.add(id);
    }
    const scopeResolution = resolveScope({
      domain,
      scopeTable: DOMAIN_SCOPE,
      unmappedDomains: UNMAPPED_DOMAINS,
    });

    if (kindResolution.status === "needs-override") {
      errors.push(
        `handlerKind override required for "${id}": ${kindResolution.reason}`,
      );
    }
    if (accessResolution.status === "needs-override") {
      errors.push(
        `access override required for "${id}": ${accessResolution.reason}`,
      );
    }
    if (scopeResolution.status === "unmapped") {
      errors.push(
        `domain "${domain}" (capability "${id}") maps to no scope; add it to DOMAIN_SCOPE or UNMAPPED_DOMAINS`,
      );
    }
    if (scopeResolution.status === "acknowledged-unmapped") {
      // Omitted from the catalog by design; reported so the gap stays visible.
      errors.push(
        `domain "${domain}" (capability "${id}") is in UNMAPPED_DOMAINS: no scope, capability omitted`,
      );
    }

    if (
      kindResolution.status !== "resolved" ||
      accessResolution.status !== "resolved" ||
      scopeResolution.status !== "resolved"
    ) {
      return;
    }

    const override = ENTRY_SCOPE_OVERRIDES[id];
    if (override !== undefined && !Object.hasOwn(SCOPE_STRICTNESS, override)) {
      errors.push(
        `capability "${id}" pins unknown scope "${override}" in ENTRY_SCOPE_OVERRIDES`,
      );
      return;
    }
    const isRead = accessResolution.access === "read";
    // The write/consent scope for this entry: an ENTRY_SCOPE_OVERRIDES pin names
    // a stricter consent family for a specific endpoint, else the domain's write
    // bucket. A READ capability resolves to that scope's read tier; a WRITE to
    // the scope itself, so scope depends on (access, domain), not domain alone.
    const consentScope = override ?? scopeResolution.writeScope;
    const accessBaseScope = isRead
      ? readScopeForDomainScope(consentScope)
      : consentScope;
    // The base the domain resolves to WITHOUT the override, for the stale-pin
    // check below (a pin that changes nothing is fail-open clutter).
    const domainBaseScope = isRead
      ? scopeResolution.readScope
      : scopeResolution.writeScope;

    let scope = accessBaseScope;
    let additionalScopes: readonly string[] = [];
    if (
      endpoint.exposure.type === "tool" ||
      endpoint.exposure.type === "covered"
    ) {
      const toolName =
        endpoint.exposure.type === "tool"
          ? endpoint.exposure.name
          : endpoint.exposure.by;
      const entryScope = resolveEntryScopeAgainstTool({
        id,
        base: accessBaseScope,
        toolName,
        toolScope: toolScopeByName.get(toolName),
      });
      if (entryScope.status === "error") {
        errors.push(entryScope.message);
        return;
      }
      scope = entryScope.scope;
      const coveringAdditionalScopes = toolAdditionalScopesByName.get(toolName);
      if (coveringAdditionalScopes === undefined) {
        errors.push(
          `capability "${id}" references unknown covering tool "${toolName}"`,
        );
        return;
      }
      additionalScopes = [...new Set(coveringAdditionalScopes)].filter(
        (requiredScope) => requiredScope !== scope,
      );
      if (override !== undefined) {
        // The pin is "used" only when it changed the outcome; a pin the domain
        // scope would have resolved identically without is stale.
        const withoutPin = resolveEntryScopeAgainstTool({
          id,
          base: domainBaseScope,
          toolName,
          toolScope: toolScopeByName.get(toolName),
        });
        if (
          withoutPin.status === "error" ||
          withoutPin.scope !== entryScope.scope
        ) {
          scopeOverrideUses.add(id);
        }
      }
    } else if (override !== undefined && accessBaseScope !== domainBaseScope) {
      scopeOverrideUses.add(id);
    }

    const primitiveResolution = resolveScopeAgainstPrimitives({
      derivedFromDomain:
        override === undefined && endpoint.exposure.type === "capability",
      id,
      isRead,
      scope,
      source: sourceByFile.get(endpoint.file) ?? "",
    });
    if (primitiveResolution.status === "error") {
      errors.push(primitiveResolution.message);
      return;
    }
    scope = primitiveResolution.scope;
    additionalScopes = withEntryAdditionalScopes({
      additionalScopes,
      domainWriteScope: scopeResolution.writeScope,
      id,
      isRead,
      scope,
      uses: additionalScopeUses,
    });

    const inputSchema = buildInputSchema(endpoint.config);
    const compactedInputSchema = compactInputSchemaGuarded({
      errors,
      id,
      inputSchema,
    });
    // Transport disposition: parsed from the handler config, then bound to the
    // LIVE (pre-compaction) schema so the check reads the same fields the
    // handler declares. A malformed or contradicted declaration fails the
    // export rather than shipping a catalog entry that misdescribes what the
    // generic transport can carry.
    const transportParse = parseCapabilityTransport(
      endpoint.config["transport"],
    );
    if (transportParse.status === "malformed") {
      errors.push(
        `capability "${id}" has a malformed \`transport\` declaration; see CapabilityTransport in apps/api/src/lib/capability-transport.ts`,
      );
      return;
    }
    const { transport } = transportParse;
    const transportErrors = checkTransportAgainstDerived({
      id,
      transport,
      binaryScan: scanBinarySchemaFields(inputSchema),
    });
    for (const message of transportErrors) {
      errors.push(message);
    }
    if (transportErrors.length > 0) {
      return;
    }
    // Preserve reviewed tool/domain gates; required handler feature access
    // also supplies a deployment gate for capabilities in a mixed domain.
    const coveringToolName = coveringToolOf(endpoint.exposure);
    const inheritedFeature =
      coveringToolName === undefined
        ? undefined
        : toolFeatureByName.get(coveringToolName);
    const featureAccess = parseFeatureRequirement(
      endpoint.config["featureAccess"],
    );
    const consumesServices = serviceConsumptionOf(
      endpoint.exposure,
      toolServicesByName,
    );
    entries.push(
      buildCatalogEntry({
        id,
        description: readDescription(endpoint.config),
        kind: kindResolution.kind,
        access: accessResolution,
        consumesServices,
        readClass: resolveReadClassification({
          id,
          access: accessResolution.access,
          exposure: endpoint.exposure,
          toolReadClassesByName,
        }),
        scope,
        additionalScopes,
        accountScope,
        requestTimeoutMs,
        idempotency,
        hasPermissions,
        permissions,
        compactedInputSchema,
        exposure: endpoint.exposure,
        feature: resolveCapabilityDeploymentFeature({
          registry: FEATURE_REGISTRY,
          requirement: featureAccess,
          inheritedFeature,
          domainFeature: DOMAIN_FEATURE[domain],
        }),
        featureAccess,
        transport,
        allowsArchivedWorkspace:
          endpoint.config["workspaceStatus"] === "active-or-archived",
      }),
    );
    entryDefinitions.set(id, endpoint.definition);
    dispatchRecords.push({
      id,
      importPath: deriveHandlerImportPath(endpoint.file),
      exportName: endpoint.exportName,
      featureAccess,
    });
    const source = sourceByFile.get(endpoint.file);
    if (source !== undefined) {
      entrySources.push({ id, source });
    }
  };

  for (const endpoint of endpoints) {
    projectEndpoint(endpoint);
  }

  validateGeneratedFeatureDeclarations({
    registry: FEATURE_REGISTRY,
    endpoints,
    sources: featureSources,
    dispatchRecords,
    invoiceManagementFiles,
    summaryStore,
  });

  // Class guards over the built entries (context-fidelity, file-response,
  // route-hook, archived-flag). Extracted to keep buildCatalog's complexity in
  // check; each pushes reviewer-actionable errors that fail the export.
  // The mounted routes, after discovery seeded the env defaults their module
  // graph validates at load.
  const { apiRoutes } = await import("../src/api-routes");
  const { classifyRouteGate } = await import("../src/lib/route-gates");
  for (const message of collectClassGuardErrors({
    entries,
    entrySources,
    entryDefinitions,
    routes: apiRoutes,
    classifyRouteGate,
    toolFeatureByName,
  })) {
    errors.push(message);
  }

  for (const id of Object.keys(HANDLER_KIND_OVERRIDES)) {
    if (!kindOverrideUses.includes(id)) {
      errors.push(
        `stale HANDLER_KIND_OVERRIDES entry "${id}": no ambiguous handler file uses it (remove it)`,
      );
    }
  }
  for (const id of DESTRUCTIVE_NAME_OPT_OUTS) {
    if (!optOutUses.has(id)) {
      errors.push(
        `stale DESTRUCTIVE_NAME_OPT_OUTS entry "${id}": the delete/remove name heuristic would not escalate it (remove it)`,
      );
    }
  }
  for (const id of Object.keys(ENTRY_ADDITIONAL_SCOPES)) {
    if (!additionalScopeUses.has(id)) {
      errors.push(
        `stale ENTRY_ADDITIONAL_SCOPES entry "${id}": no catalog capability has that id (remove it)`,
      );
    }
  }
  for (const id of Object.keys(ENTRY_SCOPE_OVERRIDES)) {
    if (!scopeOverrideUses.has(id)) {
      errors.push(
        `stale ENTRY_SCOPE_OVERRIDES entry "${id}": the domain scope resolves identically without it (remove it)`,
      );
    }
  }
  for (const domain of Object.keys(DOMAIN_SCOPE)) {
    if (!presentDomains.has(domain)) {
      errors.push(
        `stale DOMAIN_SCOPE entry "${domain}": no catalog capability is in that domain (remove it)`,
      );
    }
  }
  for (const domain of UNMAPPED_DOMAINS) {
    if (!presentDomains.has(domain)) {
      errors.push(
        `stale UNMAPPED_DOMAINS entry "${domain}": no catalog capability is in that domain (remove it)`,
      );
    }
  }
  const presentVerbs = new Set(entries.map(({ id }) => deriveActionVerb(id)));
  for (const verb of DOMAIN_ACTION_VERBS) {
    if (!presentVerbs.has(verb)) {
      errors.push(
        `stale DOMAIN_ACTION_VERBS entry "${verb}": no catalog capability ends in that verb (remove it)`,
      );
    }
  }

  entries.sort((a, b) => compareCapabilityIds(a.id, b.id));
  dispatchRecords.sort((a, b) => compareCapabilityIds(a.id, b.id));
  const routesByDefinition = Map.groupBy<object, (typeof apiRoutes)[number]>(
    apiRoutes,
    ({ definition }) => definition,
  );
  const routesById = new Map(
    [...entryDefinitions].map(([id, definition]) => [
      id,
      (routesByDefinition.get(definition) ?? []).map(
        ({ method, path: routePath }) => `${method} ${routePath}`,
      ),
    ]),
  );
  return {
    entries,
    routesById,
    dispatchRecords,
    errors,
    internalWaiverCounts,
  };
};

const printErrors = (errors: readonly string[]): void => {
  console.error(
    "\nexport-capability-catalog: cannot generate the catalog until these are resolved:",
  );
  for (const error of errors) {
    printError(`  ${error}`);
  }
};

/** Collect every capability leaf's real command path from the generated tree. */
const collectCapabilityCommandPaths = (
  node: RouteNode,
  into: Map<string, readonly string[]>,
): void => {
  if (node.kind === "capability-leaf") {
    into.set(node.spec.capabilityId, node.spec.commandPath);
    return;
  }
  if (node.kind === "route") {
    for (const child of Object.values(node.children)) {
      collectCapabilityCommandPaths(child, into);
    }
  }
};

type CliCommandPathsResult = {
  cliCommandPathById: Map<string, readonly string[]>;
  errors: string[];
};

/**
 * The REAL generated CLI command path per capability id, for the coverage doc:
 * run the CLI's own `buildCliRouteTree` over the same inputs codegen consumes —
 * the live tool registry (the source `registry-snapshot.json` is projected
 * from) plus the just-serialized catalog, revalidated through the CLI's own
 * `parseCapabilityCatalog` so both sides see the identical projection. Curated
 * commands win collisions and a colliding capability relocates under
 * `stella capability <domain> <action>`, exactly as in the shipped CLI.
 * Registry imports stay dynamic so the env is seeded before the module graph
 * validates it (same ordering as buildCatalog).
 */
const computeCliCommandPaths = async (
  serializedCatalog: string,
): Promise<CliCommandPathsResult> => {
  const errors: string[] = [];
  const cliCommandPathById = new Map<string, readonly string[]>();

  const cliEntries = parseCapabilityCatalog(JSON.parse(serializedCatalog));
  if (cliEntries === null) {
    errors.push(
      "coverage doc: the generated catalog failed the CLI's parseCapabilityCatalog validation; fix the exporter/loader mismatch",
    );
    return { cliCommandPathById, errors };
  }

  const { DEFAULT_MCP_TOOL_DEFINITIONS: narrowToolDefinitions } =
    await import("../src/mcp/static-tool-definitions");
  const { DEFAULT_MCP_CLI_ANNOTATIONS } =
    await import("../src/mcp/static-cli-metadata");
  const toolDefinitions: readonly McpToolDefinition[] = narrowToolDefinitions;
  const listings = toolDefinitions.map((tool) => {
    const listing: {
      name: string;
      description: string;
      inputSchema: Record<string, unknown>;
      annotations: {
        title: string;
        readOnlyHint: boolean;
        destructiveHint: boolean;
      };
    } = {
      name: tool.name,
      description: tool.description,
      inputSchema: tool.inputSchema,
      annotations: {
        title: tool.annotations.title,
        readOnlyHint: tool.annotations.readOnlyHint,
        destructiveHint: tool.annotations.destructiveHint,
      },
    };
    return listing;
  });

  const built = Result.try(() =>
    buildCliRouteTree({
      listings,
      annotations: DEFAULT_MCP_CLI_ANNOTATIONS,
      entries: cliEntries,
    }),
  );
  if (Result.isError(built)) {
    const cause = rejectionCause(built.error);
    errors.push(
      `coverage doc: buildCliRouteTree failed: ${cause instanceof Error ? cause.message : String(cause)}`,
    );
    return { cliCommandPathById, errors };
  }
  collectCapabilityCommandPaths(built.value.tree, cliCommandPathById);
  return { cliCommandPathById, errors };
};

// Discovery imports descriptor helpers that consume these bindings. Seed only
// the absent module, which resolution needs; generation replaces it.
const buildRepositoryCatalog = async (summaryStore?: ModuleSummaryStore) => {
  const bindings = new URL(
    "../src/mcp/generated/capability-feature-bindings.ts",
    import.meta.url,
  );
  if (!(await Bun.file(bindings).exists())) {
    await mkdir(new URL("./", bindings), { recursive: true });
    await Bun.write(bindings, EMPTY_CAPABILITY_BINDINGS);
  }
  // Only generation passes a summary store; guards read the current outputs.
  if (summaryStore !== undefined) {
    hidePreviousRuntime();
  }
  return buildCatalog(summaryStore);
};

let repositoryCatalog: ReturnType<typeof buildRepositoryCatalog> | undefined;

/**
 * Build repository contract data without requiring the npm package's shards.
 * Only generation passes a summary store; guards read every module anew.
 */
export const buildCapabilityCatalog = async (
  summaryStore?: ModuleSummaryStore,
) => {
  repositoryCatalog ??= buildRepositoryCatalog(summaryStore);
  const { entries, errors } = await repositoryCatalog;
  if (errors.length > 0) {
    panic(`Capability catalog generation failed:\n${errors.join("\n")}`);
  }
  // Match the npm contract's canonical object-key order as well as its values:
  // CLI flag ordering follows schema property insertion order.
  return entries.map((entry) => {
    const shard: unknown = JSON.parse(serializeCapabilityShard(entry));
    return shard;
  });
};

/**
 * What one export produces from its single catalog build: the coverage doc and
 * embedded API runtime, the npm package shards, or both.
 */
type CatalogExportScope = "runtime" | "shards" | "both";

// Repeated calls rescan handler files; already imported modules remain warm.
// Callers must start a new process when changing an existing handler's source.
export const exportCapabilityCatalog = async (
  mode: "write" | "check",
  scope: CatalogExportScope = "runtime",
  catalogDirectory = CATALOG_PATH,
): Promise<number> => {
  const checkMode = mode === "check";
  const shardsInScope = scope !== "runtime";
  const runtimeInScope = scope !== "shards";
  const { entries, routesById, errors, internalWaiverCounts } =
    await buildRepositoryCatalog();

  if (errors.length > 0) {
    printErrors(errors);
    return 1;
  }

  const serialized = serializeCatalog(entries);
  const catalogShards = new Map(
    entries.map((entry) => [
      `${entry.id}.json`,
      serializeCapabilityShard(entry),
    ]),
  );
  const { cliCommandPathById, errors: pathErrors } =
    await computeCliCommandPaths(serialized);
  // Reachability agreement, asserted in BOTH directions over the real generated
  // route tree: the set of capability entries this exporter calls invocable must
  // equal the set the CLI generator actually emitted leaves for. That is what
  // binds `isTransportInvocable` here to the CLI's mirrored copy of the same
  // predicate — a divergence (a suppressed entry leaking into the CLI, or a
  // fileless-exposed entry silently dropped) fails the export instead of
  // shipping a doc row with a wrong or absent invocation.
  const invocableIds = new Set(
    entries
      .filter(
        (entry) =>
          entry.mcp.type === "capability" &&
          isTransportInvocable(entry.transport),
      )
      .map((entry) => entry.id),
  );
  for (const id of invocableIds) {
    if (!cliCommandPathById.has(id)) {
      pathErrors.push(
        `capability "${id}" is invocable over the generic transport but the CLI generator emitted no command for it; the CLI's transport predicate disagrees with apps/api/src/lib/capability-transport.ts`,
      );
    }
  }
  for (const entry of entries) {
    if (
      entry.mcp.type === "capability" &&
      !invocableIds.has(entry.id) &&
      cliCommandPathById.has(entry.id)
    ) {
      pathErrors.push(
        `capability "${entry.id}" is not invocable over the generic transport but the CLI generator emitted a command for it; the CLI's transport predicate disagrees with apps/api/src/lib/capability-transport.ts`,
      );
    }
  }
  if (pathErrors.length > 0) {
    printErrors(pathErrors);
    return 1;
  }

  // Unpadded rows keep a wider cell from rewriting every other row. This
  // generated document is excluded from the formatter for the same reason.
  const doc = serializeCoverageDoc({
    entries: entries.map((entry) => ({
      ...entry,
      routes: routesById.get(entry.id) ?? [],
    })),
    cliCommandPathById,
    internalWaiverCounts,
  });

  const catalogDrift = shardsInScope
    ? await syncCapabilityShards({
        directory: catalogDirectory,
        shards: catalogShards,
        mode,
      })
    : [];
  if (!checkMode) {
    if (runtimeInScope) {
      await writeCapabilityRuntime(entries);
      await Bun.write(COVERAGE_DOC_PATH, doc);
    }
    const written = {
      runtime: "coverage and runtime",
      shards: "npm shards",
      both: "npm shards, coverage and runtime",
    }[scope];
    process.stderr.write(
      `export-capability-catalog: wrote ${written} for ${entries.length} capabilities\n`,
    );
    return 0;
  }
  const committedDoc = !runtimeInScope
    ? doc
    : await Bun.file(COVERAGE_DOC_PATH)
        .text()
        .catch(() => null);
  if (catalogDrift.length === 0 && committedDoc === doc) {
    console.log(
      `export-capability-catalog: OK. ${entries.length} capabilities are up to date.`,
    );
    return 0;
  }
  for (const file of catalogDrift) {
    console.error(`Capability shard drift: ${file}`);
  }
  if (committedDoc !== doc) {
    console.error("Capability coverage doc drift");
  }
  return 1;
};

// The handler graph transitively opens a Redis subscriber (lib/sse.ts) at import
// time and never unrefs it, so this one-off script's event loop would hang. The
// work is done here; exit explicitly like export-mcp-tool-registry.ts.
if (import.meta.main) {
  const out = process.argv.indexOf("--out");
  const catalogDirectory =
    out === -1
      ? CATALOG_PATH
      : path.resolve(
          process.argv.at(out + 1) ?? panic("--out requires a directory"),
        );
  process.exit(
    await exportCapabilityCatalog(
      process.argv.includes("--check") ? "check" : "write",
      process.argv.includes("--catalog-only") ? "shards" : "runtime",
      catalogDirectory,
    ),
  );
}
