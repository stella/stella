// MCP coverage guard.
//
// Companion to the required `mcp` disposition on every safe-handler config
// (`apps/api/src/lib/api-handlers.ts`). The type system already forces every
// endpoint to declare an `McpExposure`; this runtime guard adds the checks a
// type cannot express:
//
//   1. every enumerated endpoint config actually carries an `mcp` disposition
//      with a valid `type` (defense-in-depth against a bypassed type);
//   2. every `tool`/`covered` reference names a real static MCP tool;
//   3. no static MCP tool is orphaned — each is reachable through a
//      `type: "tool"` endpoint, a `type: "covered"` endpoint, or a documented
//      entry in TOOLS_WITHOUT_ENUMERABLE_ENDPOINT (inline-in-routes or static
//      tools the module glob cannot reach);
//   4. no endpoint is `pending`: the disposition names a gap, so it fails;
//   5. a hidden-endpoint invariant: per file, the number of `createSafe*Handler`
//      factory call sites must equal the number of `{ config, handler }` exports
//      the guard could enumerate (plus a pinned inline count for allowlisted
//      files). A factory call whose result is never exported as `{ config,
//      handler }` — inline in a route file, or assigned to a non-exported local —
//      would otherwise carry an `mcp` disposition the ratchet never sees.
//
// Enumeration is by module glob + dynamic import of every `{ config, handler }`
// export a handler module exposes (the default export and any named exports),
// not the mounted route table: the identifiers and the hidden-endpoint count
// are per module, which the table does not record. Route wiring itself stays
// typecheck-enforced separately. An endpoint's
// identifier is its repo-relative module path for the default export, or
// `path#exportName` for a named export. Endpoints defined inline in a route file
// (not exported as `{ config, handler }`) are typecheck-enforced for `mcp` but
// not enumerated here; those files are pinned in INLINE_ENDPOINT_ALLOWLIST with
// their exact inline call count so a new inline endpoint fails check (5), and the
// few inline endpoints that back a tool are pinned in
// TOOLS_WITHOUT_ENUMERABLE_ENDPOINT so the orphan check stays honest.
//
// Modes:
//   bun apps/api/scripts/mcp-coverage-guard.ts              CI gate (exit 1 on failure)
//   bun apps/api/scripts/mcp-coverage-guard.ts --self-test  prove the detectors fire
//
// CI-only by design (it imports the handler graph): wired into
// `.github/workflows/ci.yml` and `bun run verify`, not oxlint.

import { compareCodeUnit } from "@stll/collation";

import type { ParsedExposure } from "./lib/enumerate-safe-handlers";
import {
  discoverSafeHandlers,
  enumerateModuleEndpoints,
  isEndpointModule,
  isRecord,
  parseExposure,
  toEndpointIdentifier,
} from "./lib/enumerate-safe-handlers";

const EXPOSURE_TYPES = [
  "tool",
  "covered",
  "capability",
  "internal",
  "pending",
] as const;
type ExposureType = (typeof EXPOSURE_TYPES)[number];

/**
 * Files that legitimately define endpoints inline (via a `createSafe*Handler`
 * call whose result is mounted directly into a route table, never exported
 * as a `{ config, handler }` module) rather than as an enumerable export. Each
 * entry pins the exact number of inline factory call sites so the
 * hidden-endpoint invariant still fails if one more inline endpoint is added.
 * These are the route files where `no-inline-endpoint-in-routes` is disabled or
 * does not run (their names do not match the lint rule's `routes.ts`/`*route.ts`
 * globs). The `mcp` disposition on each inline endpoint stays typecheck-enforced;
 * only enumeration into the ratchet is waived.
 */
export const INLINE_ENDPOINT_ALLOWLIST: Record<string, number> = {
  // The subject-gate wrapper: its one `createSafePublicHandler` call builds
  // the gated definition returned to callers, so it is a factory, not an
  // endpoint. Endpoints made with it count under `createSafePublicSubjectHandler`
  // in their own files.
  "apps/api/src/handlers/case-law/decisions/public-subject.ts": 1,
  "apps/api/src/handlers/case-law/public-routes.ts": 12,
  // Factories: each route table builds its decision and law resolvers with
  // its own authorization and resolved-response sink.
  "apps/api/src/handlers/legal-resolve/decision-endpoint.ts": 1,
  "apps/api/src/handlers/legal-resolve/law-endpoint.ts": 1,
  "apps/api/src/handlers/legislation/public-routes.ts": 10,
  // Built by a factory so tests can inject the bundled catalogue; all six are
  // internal-only public reads with no MCP tool.
  "apps/api/src/handlers/public-knowledge/endpoints.ts": 6,
  "apps/api/src/handlers/search/routes.ts": 1,
  "apps/api/src/handlers/workspaces/routes.ts": 1,
};

/**
 * Static MCP tools with no default-exported endpoint module for the glob to
 * enumerate. Each entry is a deliberate, reviewed waiver of the orphan check
 * with the reason the tool is unreachable by module enumeration. Keep this in
 * sync with the actual tool backings; a stale entry (a name no longer in the
 * registry) fails the guard.
 */
const TOOLS_WITHOUT_ENUMERABLE_ENDPOINT: Record<string, string> = {
  run_document_review:
    "no dedicated endpoint: startDocumentReview selects playbook positions, while the internal panel endpoint requires confirmed positions",
  read_document_review:
    "no dedicated endpoint: document-review-tools.ts projects readDocumentReviewRunDetail for a matter and document, separate from the internal panel response",
  mint_web_handoff:
    "no dedicated REST endpoint: app-only link refresh invokes the shared handoff mint service (apps/api/src/mcp/web-handoff-links.ts)",
  search:
    "no dedicated endpoint: reads matter knowledge through the search provider (apps/api/src/mcp/compat-tools.ts, getSearchReader); search.results.list is a separate capability",
  search_across_matters:
    "no dedicated endpoint: reads matter knowledge through the search provider (apps/api/src/mcp/stella-tools.ts, getSearchReader)",
  lookup_court_proceeding:
    "no dedicated endpoint: the MCP handler uses the InfoSoud and ISIR registry clients; the internal matter endpoint reads only InfoSoud",
  search_case_law:
    "inline endpoint: apps/api/src/handlers/case-law/public-routes.ts POST /case/decisions/search",
  case_law_coverage:
    "inline endpoint: apps/api/src/handlers/case-law/public-routes.ts GET /coverage",
  resolve_case_law_decision:
    "inline endpoint: apps/api/src/handlers/legal-resolve/routes.ts GET /case/:country/decisions/resolve, shared resolveDecision service",
  resolve_law_citation:
    "inline endpoint: apps/api/src/handlers/legal-resolve/routes.ts GET /law/:country/citations/resolve, shared resolveLawCitation service",
  read_case_law_decision:
    "inline endpoint: apps/api/src/handlers/case-law/public-routes.ts GET /case/decisions/:decisionId",
  verify_quote:
    "no enumerable endpoint: MCP handler shares verifyDecisionQuotation with the public POST /case/decisions/quotes/verify route (apps/api/src/handlers/case-law/decisions/quotes/check.ts), which is not a capability",
  read_case_law_citations:
    "no dedicated endpoint: MCP handler reads the citation graph with its citing passages directly (apps/api/src/handlers/case-law/decisions/citation-passages.ts)",
  preview_case_law_results:
    "no dedicated endpoint: MCP results panel uses public decision summaries (apps/api/src/lib/case-law/decision-summaries.ts)",
  open_case_law_decision:
    "no dedicated endpoint: MCP reader entry over the public decision read the inline GET /case/decisions/:decisionId uses (apps/api/src/handlers/case-law/decisions/reader.ts)",
  read_case_law_decision_blocks:
    "no dedicated endpoint: app-only MCP reader page stream over the same public decision read, citations and provision previews (apps/api/src/handlers/case-law/decisions/reader.ts)",
  preview_cited_provision:
    "no dedicated endpoint: app-only MCP preview over the existing consolidated provision preview service (apps/api/src/mcp/decision-reader-tools.ts)",
  list_case_law_courts:
    "no dedicated endpoint: app-only MCP court list over the court-filter vocabulary search_case_law already reads (apps/api/src/mcp/case-law-court-filter.ts)",
  read_provision_history:
    "inline endpoint: apps/api/src/handlers/legislation/public-routes.ts GET /law/statutes/:documentId/provisions/:anchor/history",
  read_statute_provisions:
    "no dedicated endpoint: MCP handler reads provision text out of the consolidations it resolves (apps/api/src/handlers/legislation/provision-text.ts over apps/api/src/lib/legal-search/legislation-version-blocks.ts); the HTTP provision preview is a browser citation view with its own cache-control and route gate",
  read_content_across_matters:
    "no dedicated endpoint: MCP handler reads extractedContent directly (apps/api/src/mcp/stella-tools.ts)",
  fetch:
    "no dedicated endpoint: compat alias, MCP handler reads extractedContent directly (apps/api/src/mcp/compat-tools.ts)",
  prepare_file_comparison:
    "no dedicated endpoint: MCP-only tool reserving short-lived comparison staging outside matter storage (apps/api/src/mcp/file-comparison-prepare-tool.ts)",
  compare_documents_download:
    "no dedicated endpoint: read-only projection of the document comparison shared with the released compare_documents tool (apps/api/src/mcp/document-compare-tool.ts)",
  read_file_delivery_text:
    "no dedicated endpoint: MCP-only pagination over the caller's existing delivery using the shared file text reader (apps/api/src/mcp/file-delivery-text-tool.ts)",
  prepare_file_comparison_from_links:
    "no dedicated endpoint: MCP-only tool downloading two files from HTTPS links into the same comparison staging (apps/api/src/mcp/file-comparison-links-tool.ts)",
  open_file_comparison:
    "no dedicated endpoint: MCP-only launcher for the portable two-file comparison App, which stages through prepare_file_comparison (apps/api/src/mcp/file-comparison-picker-tool.ts)",
  prepare_feedback:
    "no dedicated endpoint: sanitize-only draft step, returns the report for human approval and writes nothing (apps/api/src/mcp/feedback-tools.ts)",
  reformat_into_template:
    "no dedicated endpoint: MCP and chat tool over the house-style formatter; it reads the stored document and template and saves the output through createEntityFromBuffer (apps/api/src/mcp/reformat-into-template-tool.ts)",
  reformat_into_template_download:
    "no dedicated endpoint: MCP and chat tool over the house-style formatter; it reads the stored document and template and returns a temporary DOCX download (apps/api/src/mcp/reformat-into-template-tool.ts)",
  read_site_notes:
    "no dedicated endpoint: the agent's own website notes, read through the store the chat tool and Settings share (apps/api/src/mcp/site-notes-tools.ts)",
  search_memory:
    "no dedicated endpoint: the assistant's search of saved memories within one chat's matters; Settings lists memories at /v1/memories (apps/api/src/mcp/memory-tools.ts)",
  search_library:
    "no dedicated endpoint: one search over every book of the organization, with where each hit is, or the book list; the library routes it shares its reads with are the `library.list` and `library.editions.search` capabilities (apps/api/src/mcp/library-tools.ts)",
  read_library_section:
    "no dedicated endpoint: a section's text in windows by section id alone; the page's own read is the `library.editions.sections.get` capability (apps/api/src/mcp/library-tools.ts)",
  remember:
    "no dedicated endpoint: the assistant saves a memory from one chat with the member's approval; Settings creates memories at /v1/memories (apps/api/src/mcp/memory-tools.ts)",
  suggest_changes:
    "no dedicated endpoint: a run on the member's computer asks the page showing its open document to place suggestions (apps/api/src/mcp/document-edit-tools.ts)",
  save_site_notes:
    "no dedicated endpoint: the agent's own website notes, written through the store the chat tool shares; Settings lists and removes them at /v1/chat/browser-site-notes (apps/api/src/mcp/site-notes-tools.ts)",
  submit_feedback:
    "inline endpoint: apps/api/src/handlers/feedback/routes.ts POST /v1/feedback (same submitFeedbackReport service)",
  list_capabilities:
    "no dedicated endpoint: curated meta-tool over the capability catalog (apps/api/src/mcp/capability-tools.ts)",
  describe_capability:
    "no dedicated endpoint: curated meta-tool over the capability catalog (apps/api/src/mcp/capability-tools.ts)",
  read_capability:
    "no dedicated endpoint: curated read executor dispatching read catalog capabilities (apps/api/src/mcp/capability-tools.ts)",
  write_capability:
    "no dedicated endpoint: curated write executor dispatching mutation catalog capabilities (apps/api/src/mcp/capability-tools.ts)",
  upload_document_version:
    "no dedicated endpoint: MCP host adapter bridges attached files through the canonical upload lifecycle (apps/api/src/mcp/document-file-upload.ts)",
  open_document_version_upload:
    "no dedicated endpoint: MCP-only launcher resolves an authorized document target for the portable upload App (apps/api/src/mcp/document-tools.ts)",
  delete_task:
    "no dedicated endpoint: reuses the entities delete handler already claimed by delete_document, confined to kind task (apps/api/src/mcp/matter-tools.ts)",
  configure_template_fields:
    "no dedicated endpoint: MCP-only tool writing field configuration through the configure service (apps/api/src/handlers/templates/configure-template-fields-service.ts)",
};

// Re-exported from the shared enumeration lib so the guard's own test suite
// (which imports these from `./mcp-coverage-guard`) keeps its import surface.
export {
  enumerateModuleEndpoints,
  isEndpointModule,
  parseExposure,
  toEndpointIdentifier,
};
export type { ParsedExposure };

export type CoverageIssues = {
  missingMcp: string[];
  invalidExposure: string[];
  unknownToolNames: { id: string; name: string }[];
  orphanTools: string[];
  staleWaivers: string[];
};

type ClassifyInput = {
  appTools: readonly { app: string; name: string }[];
  endpoints: readonly { id: string; exposure: ParsedExposure }[];
  registryToolNames: readonly string[];
  waivers: Record<string, string>;
};

/**
 * Pure coverage classification: given the parsed endpoints, the registry tool
 * names, and the inline/static waiver map, compute every category of failure.
 * Kept pure (no I/O) so the test suite can exercise the logic directly.
 */
export const classifyCoverage = ({
  appTools,
  endpoints,
  registryToolNames,
  waivers,
}: ClassifyInput): CoverageIssues => {
  const registry = new Set(registryToolNames);
  const missingMcp: string[] = [];
  const invalidExposure: string[] = [];
  const unknownToolNames: { id: string; name: string }[] = [];
  const referencedTools = new Set<string>();

  for (const { id, exposure } of endpoints) {
    if (exposure.type === "invalid") {
      if (exposure.raw === undefined) {
        missingMcp.push(id);
      } else {
        invalidExposure.push(id);
      }
      continue;
    }
    if (exposure.type === "tool") {
      referencedTools.add(exposure.name);
      if (!registry.has(exposure.name)) {
        unknownToolNames.push({ id, name: exposure.name });
      }
    } else if (exposure.type === "covered" || exposure.type === "capability") {
      const { by } = exposure;
      if (by !== undefined) {
        referencedTools.add(by);
        if (!registry.has(by)) {
          unknownToolNames.push({ id, name: by });
        }
      }
    }
  }

  for (const { app, name } of appTools) {
    referencedTools.add(name);
    if (!registry.has(name)) {
      unknownToolNames.push({ id: `app:${app}`, name });
    }
  }

  const orphanTools: string[] = [];
  for (const tool of registryToolNames) {
    if (referencedTools.has(tool) || tool in waivers) {
      continue;
    }
    orphanTools.push(tool);
  }

  // A waiver naming a tool that no longer exists in the registry is stale and
  // must be removed, so the waiver map only ever documents real backings.
  const staleWaivers = Object.keys(waivers)
    .filter((tool) => !registry.has(tool))
    .toSorted();

  return {
    missingMcp: missingMcp.toSorted(),
    invalidExposure: invalidExposure.toSorted(),
    unknownToolNames: unknownToolNames.toSorted((a, b) =>
      compareCodeUnit(a.id, b.id),
    ),
    orphanTools: orphanTools.toSorted(),
    staleWaivers,
  };
};

/** Endpoints still declaring the `pending` disposition, sorted. */
export const findPendingEndpoints = (
  endpoints: readonly { id: string; exposure: ParsedExposure }[],
): string[] =>
  endpoints
    .filter(({ exposure }) => exposure.type === "pending")
    .map(({ id }) => id)
    .toSorted();

export type FileEndpointCount = {
  id: string;
  callCount: number;
  enumerableCount: number;
};

export type HiddenEndpointMismatch = FileEndpointCount & { allowed: number };

/**
 * Hidden-endpoint invariant: per file, the factory call-site count must equal
 * the enumerable `{ config, handler }` endpoints plus the allowlisted inline
 * count (0 when not allowlisted). A mismatch means a factory call carries an
 * `mcp` disposition the ratchet cannot see — the endpoint must be exported as a
 * `{ config, handler }` object, or the file allowlisted with its exact inline
 * count. Pure so the self-test can exercise it.
 */
export const findHiddenEndpointMismatches = ({
  files,
  allowlist,
}: {
  files: readonly FileEndpointCount[];
  allowlist: Record<string, number>;
}): HiddenEndpointMismatch[] => {
  const mismatches: HiddenEndpointMismatch[] = [];
  for (const { id, callCount, enumerableCount } of files) {
    const allowed = allowlist[id] ?? 0;
    if (callCount !== enumerableCount + allowed) {
      mismatches.push({ id, callCount, enumerableCount, allowed });
    }
  }
  return mismatches.toSorted((a, b) => compareCodeUnit(a.id, b.id));
};

/**
 * A stale allowlist entry is a fail-open hole, not just clutter: once a file's
 * inline endpoints are migrated out (or the file is deleted), discovery skips
 * it entirely (0 factory call sites), so the mismatch check never runs there —
 * and the lingering entry would silently admit that many brand-new inline
 * endpoints later. Pure so the self-test can exercise it.
 */
export const findStaleAllowlistEntries = ({
  files,
  allowlist,
}: {
  files: readonly FileEndpointCount[];
  allowlist: Record<string, number>;
}): string[] => {
  const discovered = new Set(files.map(({ id }) => id));
  return Object.keys(allowlist)
    .filter((id) => !discovered.has(id))
    .toSorted(compareCodeUnit);
};

type Discovered = {
  endpoints: {
    id: string;
    exposure: ParsedExposure;
    config: Record<string, unknown>;
  }[];
  importErrors: { id: string; message: string }[];
  files: FileEndpointCount[];
};

const discoverEndpoints = async (): Promise<Discovered> => {
  const { endpoints, files, importErrors } = await discoverSafeHandlers();
  return {
    endpoints: endpoints.map(({ id, exposure, config }) => ({
      id,
      exposure,
      config,
    })),
    importErrors,
    files: files.map(({ id, callCount, enumerableCount }) => ({
      id,
      callCount,
      enumerableCount,
    })),
  };
};

type DeclaredRealtime = { scope: string; resourceTypes?: unknown };

const announcedResourceSets = (realtime: DeclaredRealtime): string[] => {
  if (realtime.scope === "none") {
    return [];
  }
  const { resourceTypes } = realtime;
  const types: unknown[] = Array.isArray(resourceTypes)
    ? resourceTypes
    : [resourceTypes];
  return types.map((type) => `${realtime.scope}:${String(type)}`);
};

type RealtimeEndpoint = {
  id: string;
  exposure: ParsedExposure;
  config: Record<string, unknown>;
};

const isDeclaredRealtime = (value: unknown): value is DeclaredRealtime =>
  isRecord(value) && typeof value["scope"] === "string";

const toolOf = ({ exposure }: RealtimeEndpoint): string | undefined => {
  if (exposure.type === "tool") {
    return exposure.name;
  }
  return exposure.type === "covered" ? exposure.by : undefined;
};

/**
 * A tool stands in for its routes, so it announces exactly what they declare.
 * Fails on a write route whose declaration its tool does not announce, which
 * is a change other tabs and members never see, and on a tool announcing
 * something none of its routes declares.
 */
export const findRealtimeMismatches = ({
  endpoints,
  toolRealtime,
}: {
  endpoints: readonly RealtimeEndpoint[];
  toolRealtime: Readonly<Record<string, readonly DeclaredRealtime[]>>;
}): string[] => {
  const declaredByRoutes = new Map<string, Set<string>>();
  const mismatches: string[] = [];
  for (const endpoint of endpoints) {
    const tool = toolOf(endpoint);
    if (
      tool === undefined ||
      !Object.hasOwn(toolRealtime, tool) ||
      endpoint.config["access"] === "read"
    ) {
      continue;
    }
    const sets = declaredByRoutes.get(tool) ?? new Set<string>();
    declaredByRoutes.set(tool, sets);
    const realtime = endpoint.config["realtime"];
    if (!isDeclaredRealtime(realtime)) {
      continue;
    }
    const announced = new Set(
      (toolRealtime[tool] ?? []).flatMap(announcedResourceSets),
    );
    for (const set of announcedResourceSets(realtime)) {
      sets.add(set);
      if (!announced.has(set)) {
        mismatches.push(`${endpoint.id}: ${tool} does not announce ${set}`);
      }
    }
  }
  for (const [tool, declarations] of Object.entries(toolRealtime)) {
    const routeSets = declaredByRoutes.get(tool) ?? new Set<string>();
    for (const set of declarations.flatMap(announcedResourceSets)) {
      if (!routeSets.has(set)) {
        mismatches.push(`${tool}: no route declares ${set}`);
      }
    }
  }
  return mismatches.toSorted(compareCodeUnit);
};

const printIssues = (issues: CoverageIssues): boolean => {
  let failed = false;
  if (issues.missingMcp.length > 0) {
    failed = true;
    console.error(
      "\nmcp-coverage-guard: these endpoint configs have no `mcp` disposition:",
    );
    for (const id of issues.missingMcp) {
      console.error(`  ${id}`);
    }
  }
  if (issues.invalidExposure.length > 0) {
    failed = true;
    console.error(
      "\nmcp-coverage-guard: these endpoint configs have a malformed `mcp` value:",
    );
    for (const id of issues.invalidExposure) {
      console.error(`  ${id}`);
    }
  }
  if (issues.unknownToolNames.length > 0) {
    failed = true;
    console.error(
      "\nmcp-coverage-guard: these endpoint/App references name a tool that is not in the static registry:",
    );
    for (const { id, name } of issues.unknownToolNames) {
      console.error(`  ${id} -> ${name}`);
    }
  }
  if (issues.orphanTools.length > 0) {
    failed = true;
    console.error(
      "\nmcp-coverage-guard: these registry tools are orphaned (no endpoint or MCP App manifest references them, and no TOOLS_WITHOUT_ENUMERABLE_ENDPOINT waiver):",
    );
    for (const tool of issues.orphanTools) {
      console.error(`  ${tool}`);
    }
  }
  if (issues.staleWaivers.length > 0) {
    failed = true;
    console.error(
      "\nmcp-coverage-guard: these TOOLS_WITHOUT_ENUMERABLE_ENDPOINT waivers name a tool that no longer exists — remove them:",
    );
    for (const tool of issues.staleWaivers) {
      console.error(`  ${tool}`);
    }
  }
  return failed;
};

const runCheck = async (): Promise<number> => {
  const { endpoints, importErrors, files } = await discoverEndpoints();

  if (importErrors.length > 0) {
    console.error(
      "\nmcp-coverage-guard: could not import these handler modules, so their `mcp` disposition could not be verified:",
    );
    for (const { id, message } of importErrors) {
      console.error(`  ${id}: ${message}`);
    }
    return 1;
  }

  const hiddenEndpoints = findHiddenEndpointMismatches({
    files,
    allowlist: INLINE_ENDPOINT_ALLOWLIST,
  });
  let hiddenEndpointFailed = false;
  if (hiddenEndpoints.length > 0) {
    hiddenEndpointFailed = true;
    console.error(
      "\nmcp-coverage-guard: these files have `createSafe*Handler` call sites that the guard cannot enumerate into the ratchet. Export each endpoint as a `{ config, handler }` object, or allowlist the file in INLINE_ENDPOINT_ALLOWLIST with its exact inline count:",
    );
    for (const { id, callCount, enumerableCount, allowed } of hiddenEndpoints) {
      const enumerable =
        allowed > 0
          ? `${enumerableCount} enumerable endpoint configs + ${allowed} allowlisted inline`
          : `${enumerableCount} enumerable endpoint configs`;
      console.error(
        `  ${id}: ${callCount} createSafe*Handler calls but ${enumerable}`,
      );
    }
  }

  const staleAllowlistEntries = findStaleAllowlistEntries({
    files,
    allowlist: INLINE_ENDPOINT_ALLOWLIST,
  });
  if (staleAllowlistEntries.length > 0) {
    hiddenEndpointFailed = true;
    console.error(
      "\nmcp-coverage-guard: these INLINE_ENDPOINT_ALLOWLIST entries no longer match a file with `createSafe*Handler` call sites (renamed, deleted, or fully migrated to endpoint modules). Remove them so they cannot admit future inline endpoints:",
    );
    for (const id of staleAllowlistEntries) {
      console.error(`  ${id}`);
    }
  }

  if (endpoints.length === 0) {
    console.error(
      "\nmcp-coverage-guard: discovered 0 endpoint modules — the guard did not exercise anything. Fix module discovery before trusting a green run.",
    );
    return 1;
  }

  const [{ MCP_STATIC_TOOL_NAMES }, { MCP_APPS }, { WRITE_TOOL_REALTIME }] =
    await Promise.all([
      import("../src/mcp/static-tool-definitions"),
      import("@stll/mcp-apps/manifest"),
      import("../src/mcp/tool-realtime"),
    ]);

  const issues = classifyCoverage({
    appTools: MCP_APPS.flatMap(({ directory, callableTools }) =>
      callableTools.map((name) => ({ app: directory, name })),
    ),
    endpoints,
    registryToolNames: MCP_STATIC_TOOL_NAMES,
    waivers: TOOLS_WITHOUT_ENUMERABLE_ENDPOINT,
  });
  const coverageFailed = printIssues(issues);

  const realtimeMismatches = findRealtimeMismatches({
    endpoints,
    toolRealtime: WRITE_TOOL_REALTIME,
  });
  if (realtimeMismatches.length > 0) {
    console.error(
      "\nmcp-coverage-guard: these write tools and their routes disagree on realtime. Keep WRITE_TOOL_REALTIME in apps/api/src/mcp/tool-realtime.ts equal to the routes' `realtime` declarations:",
    );
    for (const mismatch of realtimeMismatches) {
      console.error(`  ${mismatch}`);
    }
  }

  const pending = findPendingEndpoints(endpoints);
  if (pending.length > 0) {
    console.error(
      "\nmcp-coverage-guard: these endpoints are `pending`. Give them a real `mcp` disposition (`tool`/`covered`/`internal`):",
    );
    for (const id of pending) {
      console.error(`  ${id}`);
    }
  }

  if (
    coverageFailed ||
    pending.length > 0 ||
    hiddenEndpointFailed ||
    realtimeMismatches.length > 0
  ) {
    return 1;
  }

  console.log(
    `mcp-coverage-guard: OK. ${endpoints.length} endpoint modules enumerated, none pending; ${MCP_STATIC_TOOL_NAMES.length} static tools, no orphans.`,
  );
  return 0;
};

// Self-test: prove the detectors fire on synthetic inputs, through the same
// pure functions the real check uses. A broken detector cannot pass here.
const runSelfTest = (): number => {
  const failures: string[] = [];

  const gaps = findPendingEndpoints([
    { id: "a", exposure: { type: "internal", reason: "webhook" } },
    { id: "b", exposure: { type: "pending" } },
  ]);
  if (gaps.length !== 1 || gaps[0] !== "b") {
    failures.push("findPendingEndpoints did not flag a pending endpoint");
  }

  const unannounced = findRealtimeMismatches({
    endpoints: [
      {
        id: "a",
        exposure: { type: "covered", by: "t" },
        config: { realtime: { scope: "workspace", resourceTypes: "entity" } },
      },
    ],
    toolRealtime: { t: [] },
  });
  if (unannounced.length !== 1) {
    failures.push("findRealtimeMismatches did not flag an unannounced route");
  }

  const orphan = classifyCoverage({
    appTools: [],
    endpoints: [{ id: "x.ts", exposure: { type: "pending" } }],
    registryToolNames: ["only_tool"],
    waivers: {},
  });
  if (!orphan.orphanTools.includes("only_tool")) {
    failures.push("classifyCoverage did not flag an orphan tool");
  }

  const appReference = classifyCoverage({
    appTools: [{ app: "reader", name: "only_tool" }],
    endpoints: [],
    registryToolNames: ["only_tool"],
    waivers: {},
  });
  if (appReference.orphanTools.length > 0) {
    failures.push("classifyCoverage did not recognize an MCP App callable");
  }

  const unknownAppReference = classifyCoverage({
    appTools: [{ app: "reader", name: "missing_tool" }],
    endpoints: [],
    registryToolNames: [],
    waivers: {},
  });
  if (unknownAppReference.unknownToolNames.length !== 1) {
    failures.push("classifyCoverage accepted an unknown MCP App callable");
  }

  const badName = classifyCoverage({
    appTools: [],
    endpoints: [{ id: "x.ts", exposure: { type: "tool", name: "ghost" } }],
    registryToolNames: ["real"],
    waivers: { real: "waived" },
  });
  if (badName.unknownToolNames.length !== 1) {
    failures.push("classifyCoverage did not flag an unknown tool name");
  }

  const missing = classifyCoverage({
    appTools: [],
    endpoints: [{ id: "x.ts", exposure: { type: "invalid", raw: undefined } }],
    registryToolNames: [],
    waivers: {},
  });
  if (!missing.missingMcp.includes("x.ts")) {
    failures.push("classifyCoverage did not flag a missing mcp disposition");
  }

  const sharedEndpoint = {
    config: { mcp: { type: "internal", reason: "webhook" } },
    handler: () => null,
  };
  const namedEndpoint = {
    config: { mcp: { type: "pending" } },
    handler: () => null,
  };
  const enumerated = enumerateModuleEndpoints(
    {
      default: sharedEndpoint,
      primary: sharedEndpoint,
      extra: namedEndpoint,
      schema: { not: "an endpoint" },
    },
    "m.ts",
  );
  const enumeratedIds = enumerated.map(({ id }) => id).toSorted();
  if (
    enumeratedIds.length !== 2 ||
    enumeratedIds[0] !== "m.ts" ||
    enumeratedIds[1] !== "m.ts#extra"
  ) {
    failures.push(
      "enumerateModuleEndpoints did not discover the named export (or did not dedupe the default)",
    );
  }

  const mismatch = findHiddenEndpointMismatches({
    files: [{ id: "hidden.ts", callCount: 2, enumerableCount: 1 }],
    allowlist: {},
  });
  if (mismatch.length !== 1 || mismatch[0]?.id !== "hidden.ts") {
    failures.push(
      "findHiddenEndpointMismatches did not flag a file with an un-enumerable call site",
    );
  }

  const allowlistedExact = findHiddenEndpointMismatches({
    files: [{ id: "inline.ts", callCount: 5, enumerableCount: 0 }],
    allowlist: { "inline.ts": 5 },
  });
  if (allowlistedExact.length !== 0) {
    failures.push(
      "findHiddenEndpointMismatches flagged an allowlisted file whose inline count matched",
    );
  }

  const allowlistedOverflow = findHiddenEndpointMismatches({
    files: [{ id: "inline.ts", callCount: 6, enumerableCount: 0 }],
    allowlist: { "inline.ts": 5 },
  });
  if (
    allowlistedOverflow.length !== 1 ||
    allowlistedOverflow[0]?.id !== "inline.ts"
  ) {
    failures.push(
      "findHiddenEndpointMismatches did not flag an allowlisted file with one extra inline endpoint",
    );
  }

  const staleEntries = findStaleAllowlistEntries({
    files: [{ id: "live.ts", callCount: 2, enumerableCount: 2 }],
    allowlist: { "live.ts": 0, "gone.ts": 5 },
  });
  if (staleEntries.length !== 1 || staleEntries[0] !== "gone.ts") {
    failures.push(
      "findStaleAllowlistEntries did not flag the allowlist entry with no discovered file",
    );
  }

  if (failures.length > 0) {
    console.error("mcp-coverage-guard --self-test: FAIL");
    for (const f of failures) {
      console.error(`  ${f}`);
    }
    return 1;
  }
  console.log("mcp-coverage-guard --self-test: PASS");
  return 0;
};

if (import.meta.main) {
  process.exit(
    process.argv.includes("--self-test") ? runSelfTest() : await runCheck(),
  );
}

// Exported only for the guard's own test suite.
export { EXPOSURE_TYPES, TOOLS_WITHOUT_ENUMERABLE_ENDPOINT };
export type { ExposureType };
