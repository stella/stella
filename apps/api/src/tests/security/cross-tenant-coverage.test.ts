import { describe, expect, test } from "bun:test";
import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";

// Meta-test: the cross-tenant isolation matrices enumerate handlers and prove
// workspace A cannot reach or mutate workspace/org B's resources. Nothing stopped
// a *new* handler domain from landing without ever being added to that matrix.
// This guard fails when a `handlers/<domain>/` directory is neither exercised
// by the matrix nor carries an explicit, reasoned waiver, so a new domain is a
// deliberate decision rather than a silent gap.

const handlersDir = path.resolve(import.meta.dir, "../../handlers");
const crossTenantMatrixPaths = [
  path.resolve(import.meta.dir, "cross-tenant-handlers.test.ts"),
  // Organization mutations cross Better Auth's session boundary and use real
  // Postgres; their route matrix cannot run through the scoped PGlite fixture.
  path.resolve(
    import.meta.dir,
    "../../handlers/organizations/slug-update.postgres.test.ts",
  ),
];

/**
 * Reason a handler domain is intentionally absent from the cross-tenant
 * isolation matrix. A closed set so a waiver is a reviewed choice, not free
 * text.
 */
const WAIVER_REASON = {
  /**
   * The domain owns a tenant-scoped read/list handler that the matrix should
   * eventually exercise but does not yet. Close the gap by adding a matrix
   * case and deleting the waiver.
   */
  preExistingGap: "pre-existing gap, tracked",
  /**
   * The domain has no workspace/organization-scoped read surface to isolate:
   * auth/session/transport/upload mechanics, webhooks, health, dev-only, or
   * intentionally public reads. No cross-tenant matrix case is meaningful.
   */
  noTenantReadSurface: "no cross-tenant read surface",
  /**
   * The domain has an organization-scoped read surface, but it does not read
   * through the tenant-scoped RLS database the matrix harness exercises, so a
   * matrix case would prove nothing about how the domain actually isolates.
   * Isolation must instead be covered by a dedicated test, named here.
   */
  isolatedOutsideRlsHarness: "isolated outside the RLS harness, covered",
  /**
   * The domain's tenant-scoped reads only return rows once optional bundled
   * content is present, which the matrix harness cannot guarantee: a matrix
   * case would pass vacuously wherever that content is absent. Isolation must
   * instead be covered by a test that binds its own fixture content, named
   * here.
   */
  contentConditionedRead: "read conditioned on bundled content, covered",
} as const;

type WaiverReason = (typeof WAIVER_REASON)[keyof typeof WAIVER_REASON];

/**
 * Handler domains deliberately not in the cross-tenant matrix. Deleting an
 * entry here is the natural act once a domain gains a matrix case: the
 * "no covered domain stays waived" test below fails on a stale waiver, forcing
 * it out. Remaining `preExistingGap` rows are read/action handlers awaiting a
 * matrix case; adding those is incremental follow-up work.
 */
const CROSS_TENANT_WAIVERS: Record<string, WaiverReason> = {
  // Machine API keys live in better-auth's `apikey` table, which the scoped
  // `stella` role is denied outright (`denyStellaAccessPolicies`) — every read
  // goes through the plugin on the owner connection, so there is no RLS
  // boundary for this harness to probe. The plugin lists by owning *user*, and
  // the organization filter is applied in `handlers/api-keys/list.ts` against
  // each key's server-written metadata. That filter, and the equivalent check
  // on the credential path, are covered by
  // `tests/security/machine-api-keys.test.ts`.
  "api-keys": WAIVER_REASON.isolatedOutsideRlsHarness,
  // Bearer-token reads resolve their own organization and recheck it inside
  // SECURITY DEFINER projections, rather than using a signed-in member's RLS
  // scope. handlers/invoice-links/invoice-links.integration.test.ts covers
  // live-token positive controls and foreign-organization projection denial.
  "invoice-links": WAIVER_REASON.isolatedOutsideRlsHarness,
  // The runner socket reads and writes through the gateway's root connection;
  // every row it touches is bound to the account, organization, installation
  // and device key the upgrade proved. The binding and the refusal of another
  // device's proof are covered by `lib/desktop-runner/gateway.db.test.ts`.
  "desktop-runner": WAIVER_REASON.isolatedOutsideRlsHarness,
  // Local-development-gated inline completion stream that answers from the
  // cursor text in the request body using the caller's own active-organization
  // AI config and reads no stored tenant record.
  "ai-autocomplete": WAIVER_REASON.noTenantReadSurface,
  // Probes a caller-supplied AI provider API key against the external vendor
  // after verifying the caller's own session membership; reads no stored
  // tenant record.
  "ai-config": WAIVER_REASON.noTenantReadSurface,
  // Caller-supplied audio is transient; optional matter access is authorized
  // through MemberCaller and covered by dictation/transcribe.test.ts.
  dictation: WAIVER_REASON.noTenantReadSurface,
  // The Outlook add-in's email helpers answer from the email text in the
  // request body and read no stored record.
  ai: WAIVER_REASON.noTenantReadSurface,
  // A signed link from an email turns off its recipient's own email
  // notifications. It writes one account row the token names, belongs to no
  // organization and reads no tenant record; the token checks are covered by
  // `lib/email/notification-email.integration.test.ts`.
  "email-unsubscribe": WAIVER_REASON.noTenantReadSurface,
  // The pack catalogue itself is deployment content, not tenant data; the
  // only tenant-scoped read is which of a pack's templates the organization
  // has already installed, and that is empty until the content submodule is
  // checked out. Covered by
  // `handlers/template-packs/installs/create.db.test.ts`, which binds the
  // committed fixture content and asserts one organization neither sees nor
  // reuses another's copy.
  "template-packs": WAIVER_REASON.contentConditionedRead,
  // Account-owned export ledger keyed by the authenticated user, never by
  // organization or matter; no tenant-scoped input.
  "account-exports": WAIVER_REASON.noTenantReadSurface,
  "agent-auth": WAIVER_REASON.noTenantReadSurface,
  auth: WAIVER_REASON.noTenantReadSurface,
  dev: WAIVER_REASON.noTenantReadSurface,
  "external-preview": WAIVER_REASON.noTenantReadSurface,
  feedback: WAIVER_REASON.noTenantReadSurface,
  "folio-collab": WAIVER_REASON.noTenantReadSurface,
  health: WAIVER_REASON.noTenantReadSurface,
  "hosted-usage-webhook": WAIVER_REASON.noTenantReadSurface,
  // Admission reads only the authenticated organization's entitlement; the
  // resolved response comes exclusively from the global public-law corpus.
  "legal-resolve": WAIVER_REASON.noTenantReadSurface,
  // Fixed-CSP HTML shell with no database access or tenant-scoped input.
  "mcp-app-sandbox": WAIVER_REASON.noTenantReadSurface,
  // Fixed-CSP HTML shell with no database access or tenant-scoped input.
  "visual-sandbox": WAIVER_REASON.noTenantReadSurface,
  mcp: WAIVER_REASON.noTenantReadSurface,
  "mcp-connectors": WAIVER_REASON.noTenantReadSurface,
  // Relays signed public update manifests from the downloads CDN; no tenant data.
  "mobile-updates": WAIVER_REASON.noTenantReadSurface,
  // Deployment-owned directory access, independent of tenant membership;
  // credential denial and the projected read are covered by operator/routes.test.ts
  // and lib/db/operator-registrations/read.postgres.test.ts.
  operator: WAIVER_REASON.noTenantReadSurface,
  // Unauthenticated reads of bundled deployment content (public template
  // packs, starter playbooks); no database access or tenant-scoped input.
  "public-knowledge": WAIVER_REASON.noTenantReadSurface,
  // Anonymous screening against the global sanctions lists, read through a
  // role granted only those reference tables; no tenant-scoped input or rows.
  sanctions: WAIVER_REASON.noTenantReadSurface,
  // Like mcp-connectors: the only reads are per-user+org connection state
  // (org+user RLS) and external Microsoft Graph data. Neither is a
  // workspace-scoped surface the A-vs-B RLS matrix can meaningfully isolate.
  sharepoint: WAIVER_REASON.noTenantReadSurface,
  smoke: WAIVER_REASON.noTenantReadSurface,
  // Key-authenticated session creation writes only the fixed dedicated
  // principal and organization; it accepts no tenant identity and exposes no
  // tenant-scoped read surface.
  synthetic: WAIVER_REASON.noTenantReadSurface,
  // Public corpus ingestion has no tenant data or tenant-facing read surface.
  "soft-law": WAIVER_REASON.noTenantReadSurface,
  uploads: WAIVER_REASON.noTenantReadSurface,
  verify: WAIVER_REASON.noTenantReadSurface,
  // Static plain-text host-verification token from env; no database access.
  "well-known": WAIVER_REASON.noTenantReadSurface,
};

/** A test that stands in for the matrix while a dated waiver holds. */
type SubstituteTest = {
  /** Path relative to `apps/api/src`. */
  readonly file: string;
  /** Exact titles of the tests in `file` that prove the isolation. */
  readonly titles: readonly string[];
};

type DatedWaiver = {
  readonly reason: WaiverReason;
  /** Last day (UTC, `YYYY-MM-DD`) the waiver holds; the guard fails after it. */
  readonly expiresOn: `${number}-${number}-${number}`;
  readonly substituteTests: readonly SubstituteTest[];
};

/**
 * Waivers that must be replaced by a real matrix case. Each one expires, and
 * until then names the dedicated tests that cover the domain; the guard checks
 * those tests exist and fails once the date has passed.
 */
const DATED_CROSS_TENANT_WAIVERS: Record<string, DatedWaiver> = {
  library: {
    reason: WAIVER_REASON.isolatedOutsideRlsHarness,
    expiresOn: "2026-12-31",
    substituteTests: [
      {
        file: "handlers/library/library.db.test.ts",
        titles: [
          "enforces org-level RLS across all seven library tables and cascades deletion",
          "supports section-scoped library-edition annotations with org RLS, visibility, and work cascade",
          "resolves hierarchical provision and decision backlinks across active revisions with org RLS",
        ],
      },
    ],
  },
};

const waivedDomains = [
  ...Object.keys(CROSS_TENANT_WAIVERS),
  ...Object.keys(DATED_CROSS_TENANT_WAIVERS),
];

const apiSrcDir = path.resolve(import.meta.dir, "../..");

/**
 * Domains whose coverage is checked handler by handler rather than by a
 * single import: every handler module their `routes.ts` mounts must be
 * exercised by the matrix or carry a reasoned waiver here. One import would
 * otherwise mark the whole domain covered and hide a new route beside it.
 */
const PER_HANDLER_WAIVERS: Record<string, Record<string, WaiverReason>> = {
  chat: {
    // Authenticated public-host icon bytes contain no tenant-owned records.
    "link-icons/get": WAIVER_REASON.noTenantReadSurface,
    "link-icons/get-exact": WAIVER_REASON.noTenantReadSurface,
    // The model catalog for the caller's own organization: no record id in,
    // nothing another tenant owns out.
    "get-model-options": WAIVER_REASON.noTenantReadSurface,
    // The caller's own computers, read on the owner connection by account and
    // organization; gateway.db.test.ts covers that one member never reads or
    // answers another's runs.
    "local-runners": WAIVER_REASON.isolatedOutsideRlsHarness,
    // Approves a folder on the caller's own computer, written on the owner
    // connection only where account, organization and computer match;
    // linked-folder-approval.db.test.ts covers that another member or
    // organization records nothing.
    "local-folder-approval": WAIVER_REASON.isolatedOutsideRlsHarness,
    // Rewrites the prompt text in the request body; reads no stored record.
    "improve-prompt": WAIVER_REASON.noTenantReadSurface,
    // Plans a chart from the table in the request body; reads no stored record.
    "table-chart": WAIVER_REASON.noTenantReadSurface,
    // Deletes only the share row naming the caller and answers no record:
    // another firm's thread and the caller's own thread both read as "not
    // shared with you", so a matrix case would compare two equal refusals.
    "thread-shares/leave": WAIVER_REASON.noTenantReadSurface,
  },
};

const handlerDomains = readdirSync(handlersDir, { withFileTypes: true })
  .filter((entry) => entry.isDirectory())
  .map((entry) => entry.name)
  .toSorted();

// A domain is "covered" iff a matrix imports a handler from it. Parsing the
// import specifiers keeps this in lockstep with the real matrices: a new case
// drags its `@/api/handlers/<domain>/...` import along, and this set updates
// with no second list to maintain.
const matrixSource = crossTenantMatrixPaths
  .map((matrixPath) => readFileSync(matrixPath, "utf-8"))
  .join("\n");

const coveredDomains = new Set(
  [...matrixSource.matchAll(/@\/api\/handlers\/([^/"]+)\//gu)]
    .map((match) => match[1])
    .filter((domain): domain is string => domain !== undefined),
);

/** Handler modules of `domain` imported by `source`, relative to the domain. */
const domainHandlerImports = (source: string, domain: string): string[] =>
  [
    ...source.matchAll(
      // Domain names are directory names ([a-z0-9-]), safe in a pattern.
      new RegExp(`@/api/handlers/${domain}/([^"]+)"`, "gu"),
    ),
  ]
    .map((match) => match[1])
    .filter((modulePath): modulePath is string => modulePath !== undefined);

const mountedHandlers = (domain: string): string[] => {
  const source = readFileSync(
    path.join(handlersDir, domain, "routes.ts"),
    "utf-8",
  );
  const relativeImports = [
    ...source.matchAll(/import \w+ from "\.\/([^"]+)"/gu),
  ]
    .map((match) => match[1])
    .filter((modulePath): modulePath is string => modulePath !== undefined);
  return [
    ...domainHandlerImports(source, domain),
    ...relativeImports,
  ].toSorted();
};

describe("cross-tenant matrix coverage guard", () => {
  test("every handler domain is in the cross-tenant matrix or explicitly waived", () => {
    const uncovered = handlerDomains.filter(
      (domain) =>
        !coveredDomains.has(domain) && !waivedDomains.includes(domain),
    );
    expect(uncovered).toEqual([]);
  });

  test("no covered domain is still waived (adding a matrix case removes the waiver)", () => {
    const shadowed = waivedDomains.filter((domain) =>
      coveredDomains.has(domain),
    );
    expect(shadowed).toEqual([]);
  });

  test("every waiver names a real handler domain", () => {
    const staleWaivers = waivedDomains.filter(
      (domain) => !handlerDomains.includes(domain),
    );
    expect(staleWaivers).toEqual([]);
  });

  test("no domain carries both a standing and a dated waiver", () => {
    expect(
      Object.keys(DATED_CROSS_TENANT_WAIVERS).filter(
        (domain) => domain in CROSS_TENANT_WAIVERS,
      ),
    ).toEqual([]);
  });

  test("no dated waiver is past its expiry", () => {
    const today = new Date().toISOString().slice(0, 10);
    const expired = Object.entries(DATED_CROSS_TENANT_WAIVERS)
      .filter(([, { expiresOn }]) => expiresOn < today)
      .map(([domain, { expiresOn }]) => `${domain} (expired ${expiresOn})`);
    expect(expired).toEqual([]);
  });

  test("every dated waiver names substitute tests that exist", () => {
    const missing = Object.entries(DATED_CROSS_TENANT_WAIVERS).flatMap(
      ([domain, { substituteTests }]) => {
        if (substituteTests.length === 0) {
          return [`${domain}: no substitute tests`];
        }
        return substituteTests.flatMap(({ file, titles }) => {
          let source: string;
          try {
            source = readFileSync(path.join(apiSrcDir, file), "utf-8");
          } catch {
            return [`${domain}: ${file} missing`];
          }
          return titles
            .filter((title) => !source.includes(JSON.stringify(title)))
            .map((title) => `${domain}: ${file} has no test "${title}"`);
        });
      },
    );
    expect(missing).toEqual([]);
  });

  test.each(Object.keys(PER_HANDLER_WAIVERS))(
    "every handler %s mounts is in the matrix or explicitly waived",
    (domain) => {
      const waived = PER_HANDLER_WAIVERS[domain] ?? {};
      const exercised = new Set(domainHandlerImports(matrixSource, domain));
      const mounted = mountedHandlers(domain);
      expect(mounted.length).toBeGreaterThan(0);
      expect(
        mounted.filter(
          (handler) => !exercised.has(handler) && !(handler in waived),
        ),
      ).toEqual([]);
      // A waiver must name a mounted handler the matrix does not exercise.
      expect(
        Object.keys(waived).filter(
          (handler) => exercised.has(handler) || !mounted.includes(handler),
        ),
      ).toEqual([]);
    },
  );

  test("every cross-tenant matrix import names a real handler domain", () => {
    const unknownCovered = [...coveredDomains].filter(
      (domain) => !handlerDomains.includes(domain),
    );
    expect(unknownCovered).toEqual([]);
  });

  test("no domain carries a preExistingGap waiver", () => {
    const remainingGaps = Object.entries(CROSS_TENANT_WAIVERS)
      .filter(([, reason]) => reason === WAIVER_REASON.preExistingGap)
      .map(([domain]) => domain);
    expect(remainingGaps).toEqual([]);
  });
});
