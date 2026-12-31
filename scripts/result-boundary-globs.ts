// The `better-result` boundary: paths allowed to `throw` or `try`/`catch` (see
// AGENTS.md "Error Handling" — top-level request handlers, framework hooks,
// queue/worker entry points, and operational scripts). Everywhere else on the
// tree, error handling goes through `Result`.
//
// `oxlint.config.ts` imports this list for the
// `result-boundary/no-throw-outside-boundary` and
// `result-boundary/no-try-catch-outside-boundary` rules: the lint
// rule blocks a new violation at the boundary in real time, while the ratchet
// keeps the count in already-merged code from growing back.
export const RESULT_CONVENTION_SOURCE_GLOBS = [
  "apps/api/src/lib/**/*.{ts,tsx}",
  "apps/api/src/handlers/**/*.{ts,tsx}",
  "apps/api/src/mcp/**/*.{ts,tsx}",
  "apps/web/src/**/*.{ts,tsx}",
  "apps/visual-preview/src/**/*.{ts,tsx}",
  "apps/skill-runner/src/**/*.{ts,tsx}",
  "packages/*/src/**/*.{ts,tsx}",
] as const;

// The directories the two lint rules are switched on for: the exact set of
// two-levels-deep app directories and `packages/*/src` roots inside the source
// scope above that already sit at zero violations. Everything else stays
// unlisted, so the rules default to off there and the `throw-outside-boundary`
// / `try-catch-outside-boundary` ratchet counters in scripts/ratchet.ts hold
// the count down until a directory reaches zero and moves into this list.
//
// oxlint.config.ts spreads this list rather than restating it, so the lint
// scope and the enrolment guard cannot drift apart.
export const RESULT_CONVENTION_ENABLED_GLOBS = [
  "apps/api/src/lib/db/member-admission/**/*.ts",
  "apps/api/src/lib/entities/comments/**/*.ts",
  "apps/api/src/lib/file-delivery/**/*.ts",
  "apps/api/src/lib/signals/inbox/**/*.ts",
  "apps/api/src/lib/openai-compatible/**/*.ts",
  "apps/api/src/lib/skill-blind-tests/**/*.ts",
  "apps/api/src/handlers/inbox/**/*.ts",
  "apps/api/src/handlers/skill-blind-tests/**/*.ts",
  "apps/api/src/lib/skill-builds/**/*.ts",
  "apps/api/src/handlers/skill-builds/**/*.ts",
  "apps/api/src/lib/templates/library-usage/**/*.ts",
  "packages/registry-protocols/src/**/*.ts",
  "packages/normattiva/src/**/*.ts",
  "packages/png-encode/src/**/*.ts",
  "packages/spreadsheet/src/**/*.ts",
  "packages/citations/src/**/*.ts",
  "packages/deadlines/src/**/*.ts",
  "packages/html/src/**/*.{ts,tsx}",
  "packages/http-wire/src/**/*.ts",
  "apps/api/src/lib/data-sources/**/*.ts",
  "apps/api/src/db/online-migration-entries/**/*.ts",
  "packages/playwright-tools/src/**/*.ts",
  "packages/render-probe/src/**/*.{ts,tsx}",
  "apps/web/src/features/law-search-history/**/*.ts",
  "apps/web/src/features/sso/**/*.ts",
  "apps/web/src/features/two-factor/**/*.ts",
  "apps/web/src/features/auto-connect/**/*.ts",
  "apps/desktop/src/activity/**/*.ts",
  "apps/desktop/src/activity/**/*.tsx",
  "apps/api/src/handlers/mobile-updates/**/*.ts",
  "apps/mobile/src/app/chat-file/**/*.{ts,tsx}",
  "apps/mobile/src/app/matter/**/*.{ts,tsx}",
  "apps/mobile/src/connection/**/*.{ts,tsx}",
  "apps/mobile/src/i18n/**/*.{ts,tsx}",
  "apps/mobile/src/state/**/*.{ts,tsx}",
  "apps/mobile/src/test-support/**/*.{ts,tsx}",
  "apps/mobile/src/app/thread/**/*.{ts,tsx}",
  "apps/mobile/src/app/chat-share/**/*.{ts,tsx}",
  "apps/mobile/src/app/law/**/*.{ts,tsx}",
  "apps/mobile/src/app/task/**/*.{ts,tsx}",
  "apps/mobile/src/app/timers/**/*.{ts,tsx}",
  "apps/mobile/src/app/scan/**/*.{ts,tsx}",
  "apps/mobile/src/app/share/**/*.{ts,tsx}",
  "apps/mobile/src/components/ui/**/*.{ts,tsx}",
  "apps/mobile/src/native/**/*.{ts,tsx}",
  "apps/mobile/src/widgets/**/*.{ts,tsx}",
  "apps/mobile/src/app/document/**/*.{ts,tsx}",
  "apps/mobile/src/app/part/**/*.{ts,tsx}",
  "apps/mobile/src/app/keyboard/**/*.{ts,tsx}",
  "apps/mobile/src/components/document-viewer/**/*.{ts,tsx}",
  "apps/outlook/src/components/**/*.{ts,tsx}",
  "apps/outlook/src/i18n/**/*.{ts,tsx}",
  "apps/outlook/src/lib/oauth/**/*.{ts,tsx}",
  "apps/visual-preview/src/**/*.ts",
  "apps/skill-runner/src/**/*.ts",
  "apps/api/src/handlers/public-cors.ts",
  "apps/api/src/handlers/realtime-resource-sets.ts",
  "packages/case-law-adapters/src/pl-kio-response-budget.ts",
  "apps/api/src/handlers/case-law/ingestion/adapters/pl-kio.ts",
  "apps/api/src/lib/auth/**/*.ts",
  "apps/api/src/lib/aws/**/*.ts",
  "apps/api/src/handlers/organizations/**/*.ts",
  "apps/api/src/handlers/account-exports/**/*.ts",
  "apps/api/src/handlers/agent-auth/**/*.ts",
  "apps/api/src/handlers/ai/**/*.ts",
  "apps/api/src/handlers/ai-config/**/*.ts",
  "apps/api/src/handlers/audit-logs/**/*.ts",
  "apps/api/src/handlers/auth/**/*.ts",
  "apps/api/src/handlers/bilingual-translations/**/*.ts",
  "apps/api/src/handlers/billing-codes/**/*.ts",
  "apps/api/src/handlers/clauses/**/*.ts",
  "apps/api/src/handlers/conflict-checks/**/*.ts",
  "apps/api/src/lib/conflict-check/**/*.ts",
  "apps/api/src/handlers/contacts/**/*.ts",
  "apps/api/src/handlers/client-invoices/**/*.ts",
  "apps/api/src/handlers/desktop-feature-access/**/*.ts",
  "apps/api/src/handlers/desktop-presence/**/*.ts",
  "apps/api/src/handlers/desktop-registry/**/*.ts",
  "apps/api/src/handlers/desktop-runner/**/*.ts",
  "apps/api/src/lib/desktop-runner/**/*.ts",
  "apps/api/src/handlers/desktop-time-entries/**/*.ts",
  "apps/api/src/handlers/dev/**/*.ts",
  "apps/api/src/handlers/dictation/**/*.ts",
  "apps/api/src/handlers/document-translations/**/*.ts",
  "apps/api/src/handlers/recording-transcriptions/**/*.ts",
  "apps/api/src/handlers/document-types/**/*.ts",
  "apps/api/src/handlers/documents/**/*.ts",
  "apps/api/src/handlers/email-unsubscribe/**/*.ts",
  "apps/api/src/handlers/docx-suggestions/**/*.ts",
  "apps/api/src/handlers/entities/**/*.ts",
  "apps/api/src/handlers/entity-views/**/*.ts",
  "apps/api/src/handlers/expenses/**/*.ts",
  "apps/api/src/handlers/files/**/*.ts",
  "apps/api/src/handlers/folio-collab/**/*.ts",
  "apps/api/src/handlers/legal-resolve/**/*.ts",
  "apps/api/src/handlers/legal-reader/**/*.ts",
  "apps/api/src/handlers/library/**/*.ts",
  "apps/web/src/features/library/**/*.{ts,tsx}",
  "apps/api/src/handlers/invoice-links/**/*.ts",
  "apps/api/src/handlers/invoice-reports/**/*.ts",
  "apps/api/src/handlers/mcp/**/*.ts",
  "apps/api/src/handlers/me/**/*.ts",
  "apps/api/src/handlers/memories/**/*.ts",
  "apps/api/src/handlers/notifications/**/*.ts",
  "apps/api/src/handlers/outbound-actions/**/*.ts",
  "apps/api/src/handlers/operator/**/*.ts",
  "apps/api/src/handlers/number-series/**/*.ts",
  "apps/api/src/handlers/vat-rates/**/*.ts",
  "apps/api/src/handlers/organization-settings/**/*.ts",
  "apps/api/src/handlers/organizations/**/*.ts",
  "apps/api/src/handlers/pin-sync/**/*.ts",
  "apps/api/src/handlers/public-knowledge/**/*.ts",
  "apps/api/src/handlers/data-exports/**/*.ts",
  "apps/api/src/handlers/reports/**/*.ts",
  "apps/api/src/handlers/saved-time-narratives/**/*.ts",
  "apps/api/src/handlers/saved-searches/**/*.ts",
  "apps/api/src/handlers/sanctions/**/*.ts",
  "apps/api/src/handlers/search/**/*.ts",
  "apps/api/src/handlers/search-history/**/*.ts",
  "apps/api/src/handlers/soft-law/**/*.ts",
  "apps/api/src/handlers/seller-profiles/**/*.ts",
  "apps/api/src/handlers/tasks/**/*.ts",
  "apps/api/src/handlers/template-packs/**/*.ts",
  "apps/api/src/handlers/template-recipes/**/*.ts",
  "apps/api/src/handlers/time-timers/**/*.ts",
  "apps/api/src/handlers/uploads/**/*.ts",
  "apps/api/src/handlers/usage/**/*.ts",
  "apps/api/src/handlers/user-files/**/*.ts",
  "apps/api/src/handlers/verify/**/*.ts",
  "apps/api/src/handlers/work-obligations/**/*.ts",
  "apps/api/src/lib/account-export/**/*.ts",
  "apps/api/src/lib/ai-execution/**/*.ts",
  "apps/api/src/lib/async-context/**/*.ts",
  "apps/api/src/lib/ai-generation/**/*.ts",
  "apps/api/src/lib/chat/artefact-provenance.ts",
  "apps/api/src/lib/bbox/**/*.ts",
  "apps/api/src/lib/billing/**/*.ts",
  "apps/api/src/lib/calculators/**/*.ts",
  "apps/api/src/lib/clauses/**/*.ts",
  "apps/api/src/lib/conditions/**/*.ts",
  "apps/api/src/lib/data-export/**/*.ts",
  "apps/api/src/lib/dictation/**/*.ts",
  "apps/api/src/lib/document-citations/**/*.ts",
  "apps/api/src/lib/document-review/**/*.ts",
  "apps/api/src/lib/document-translation/**/*.ts",
  "apps/api/src/lib/document-understanding/**/*.ts",
  "apps/api/src/lib/recording-transcription/**/*.ts",
  "apps/api/src/lib/document-types/**/*.ts",
  "apps/api/src/lib/queue/**/*.ts",
  "apps/api/src/lib/imports/**/*.ts",
  "apps/api/src/lib/docx-authoring/**/*.ts",
  "apps/api/src/lib/email/correspondence/**/*.ts",
  "apps/api/src/lib/email/inbound/**/*.ts",
  "apps/api/src/lib/extraction-runs/**/*.ts",
  "apps/api/src/lib/feature-access/**/*.ts",
  "apps/api/src/lib/kill-switches/**/*.ts",
  "apps/api/src/lib/workspaces/legal-holds/**/*.ts",
  "apps/api/src/lib/fields/**/*.ts",
  "apps/api/src/lib/files/pdf-signing/**/*.ts",
  "apps/api/src/lib/github/**/*.ts",
  "apps/api/src/lib/idempotency/**/*.ts",
  "apps/api/src/lib/infosoud/**/*.ts",
  "apps/api/src/lib/json-schema/**/*.ts",
  "apps/api/src/lib/library/**/*.ts",
  "apps/api/src/lib/lists/**/*.ts",
  "apps/api/src/lib/load/**/*.ts",
  "apps/api/src/lib/machine-api-keys/**/*.ts",
  "apps/api/src/lib/push/**/*.ts",
  "apps/api/src/lib/synthetic-principal/**/*.ts",
  "apps/api/src/lib/markdown/**/*.ts",
  "apps/api/src/lib/mcp-connectors/**/*.ts",
  "apps/api/src/lib/memory/**/*.ts",
  "apps/api/src/lib/notifications/**/*.ts",
  "apps/api/src/lib/observability/**/*.ts",
  "apps/api/src/lib/proofs/**/*.ts",
  "apps/api/src/lib/payment-orders/**/*.ts",
  "apps/api/src/lib/properties/**/*.ts",
  "apps/api/src/lib/reference-rates/**/*.ts",
  "apps/api/src/lib/review-organization/**/*.ts",
  "apps/api/src/lib/s3/**/*.ts",
  "apps/api/src/lib/skills/**/*.ts",
  "apps/api/src/lib/smoke-session/**/*.ts",
  "apps/api/src/lib/system-audit/**/*.ts",
  "apps/api/src/lib/template-binding/**/*.ts",
  "apps/api/src/lib/templates/house-style/**/*.ts",
  "apps/api/src/lib/web-search/tool-services/**/*.ts",
  "apps/api/src/lib/uploads/**/*.ts",
  "apps/api/src/lib/usage/**/*.ts",
  "apps/api/src/lib/user-files/**/*.ts",
  "apps/api/src/lib/views/**/*.ts",
  "apps/api/src/lib/work-obligations/**/*.ts",
  "apps/api/src/lib/workspaces/**/*.ts",
  "apps/api/src/lib/write-contract/**/*.ts",
  "apps/desktop/src/dictation/**/*.{ts,tsx}",
  "apps/desktop/src/onboarding/**/*.{ts,tsx}",
  "apps/desktop/src/registry/**/*.{ts,tsx}",
  "apps/desktop/src/transcribe/**/*.{ts,tsx}",
  "apps/web/src/boot/**/*.{ts,tsx}",
  "apps/web/src/components/ai-elements/**/*.{ts,tsx}",
  "apps/web/src/components/ai-prompt-input/**/*.{ts,tsx}",
  "apps/web/src/components/billing/**/*.{ts,tsx}",
  "apps/web/src/components/breadcrumbs/**/*.{ts,tsx}",
  "apps/web/src/components/catalogue/**/*.{ts,tsx}",
  "apps/web/src/components/comments/**/*.{ts,tsx}",
  "apps/web/src/components/conditions/**/*.{ts,tsx}",
  "apps/web/src/components/entity-views/**/*.{ts,tsx}",
  "apps/web/src/components/file-parts/**/*.{ts,tsx}",
  "apps/web/src/components/file-tree/**/*.{ts,tsx}",
  "apps/web/src/components/legal-reader/**/*.{ts,tsx}",
  "apps/web/src/components/letterhead/**/*.{ts,tsx}",
  "apps/web/src/i18n/generated/**/*.ts",
  "packages/markdown-editor/src/**/*.{ts,tsx}",
  "apps/web/src/components/oauth-consent/**/*.{ts,tsx}",
  "apps/web/src/components/organization/**/*.{ts,tsx}",
  "apps/web/src/components/billing/**/*.{ts,tsx}",
  "apps/web/src/components/public-law-table/**/*.{ts,tsx}",
  "apps/web/src/components/references/**/*.{ts,tsx}",
  "apps/web/src/components/route-provider-scope/**/*.{ts,tsx}",
  "apps/web/src/components/setup/**/*.{ts,tsx}",
  "apps/web/src/components/sidebar/**/*.{ts,tsx}",
  "apps/web/src/components/skill-changes/**/*.{ts,tsx}",
  "apps/web/src/components/skill-publishing/**/*.{ts,tsx}",
  "apps/web/src/components/viewer/**/*.{ts,tsx}",
  "apps/web/src/features/avt/**/*.{ts,tsx}",
  "apps/web/src/features/billing/**/*.{ts,tsx}",
  "apps/web/src/features/command-palette/**/*.{ts,tsx}",
  "apps/web/src/features/correspondence/**/*.{ts,tsx}",
  "apps/web/src/features/organization/**/*.{ts,tsx}",
  "apps/web/src/features/data-room/**/*.{ts,tsx}",
  "apps/web/src/features/desktop/**/*.{ts,tsx}",
  "apps/web/src/features/guides/**/*.{ts,tsx}",
  "apps/web/src/features/inbox/**/*.{ts,tsx}",
  "apps/web/src/features/knowledge/**/*.{ts,tsx}",
  "apps/web/src/features/law-suggestions/**/*.{ts,tsx}",
  "apps/web/src/features/matter-import/**/*.{ts,tsx}",
  "apps/web/src/features/my-week/**/*.{ts,tsx}",
  "apps/web/src/features/session/**/*.{ts,tsx}",
  "apps/web/src/features/sharepoint/**/*.{ts,tsx}",
  "apps/web/src/features/time-review/**/*.{ts,tsx}",
  "apps/web/src/features/time-timers/**/*.{ts,tsx}",
  "apps/web/src/features/workspaces/**/*.{ts,tsx}",
  "apps/web/src/lib/ai-execution/**/*.{ts,tsx}",
  "apps/web/src/lib/browser-support/**/*.ts",
  "apps/web/src/lib/capabilities/**/*.{ts,tsx}",
  "apps/web/src/lib/deepl/**/*.{ts,tsx}",
  "apps/web/src/lib/drag-and-drop/**/*.{ts,tsx}",
  "apps/web/src/lib/idempotency/**/*.{ts,tsx}",
  "apps/web/src/lib/inbox/**/*.{ts,tsx}",
  "apps/web/src/lib/law-search-history/**/*.{ts,tsx}",
  "apps/web/src/lib/legal/**/*.{ts,tsx}",
  "apps/web/src/lib/notifications/**/*.ts",
  "apps/web/src/lib/persisted-state/**/*.ts",
  "apps/web/src/lib/platform/**/*.ts",
  "apps/web/src/lib/prompts/**/*.{ts,tsx}",
  "apps/web/src/lib/statutes/**/*.ts",
  "apps/web/src/lib/web-search/**/*.{ts,tsx}",
  "apps/web/src/queries/**/*.{ts,tsx}",
  "apps/web/src/routes/-protected-app/**/*.{ts,tsx}",
  "apps/web/src/routes/_protected.admin/**/*.{ts,tsx}",
  "apps/web/src/routes/_protected.settings/-components/settings-shell/**/*.{ts,tsx}",
  "apps/web/src/routes/_protected.settings/organization*.{ts,tsx}",
  "apps/web/src/routes/_protected.settings/organization/**/*.{ts,tsx}",
  "apps/web/src/routes/_protected.time_.report/**/*.{ts,tsx}",
  "apps/web/src/routes/dev/**/*.{ts,tsx}",
  "apps/web/src/routes/sitemaps/**/*.{ts,tsx}",
  "apps/web/src/security/**/*.{ts,tsx}",
  "apps/web/src/stores/**/*.{ts,tsx}",
  "apps/web/src/tear/**/*.{ts,tsx}",
  "apps/web/src/testing/**/*.{ts,tsx}",
  "packages/agent-input/src/**/*.ts",
  "packages/mcp-kit/src/**/*.ts",
  "packages/ai-catalog/src/**/*.ts",
  "packages/analytics-config/src/**/*.ts",
  "packages/api-client/src/**/*.ts",
  "packages/auth-model/src/**/*.ts",
  "packages/brand/src/**/*.ts",
  "packages/calculations/src/**/*.ts",
  "packages/case-law-parsers/src/**/*.ts",
  "packages/catalogue/src/**/*.ts",
  "packages/chat-limits/src/**/*.ts",
  "packages/clipboard/src/**/*.ts",
  "packages/collections/src/**/*.ts",
  "packages/concurrency/src/**/*.ts",
  "packages/conditions/src/**/*.ts",
  "packages/country-codes/src/**/*.ts",
  "packages/db-load-gate/src/**/*.ts",
  "packages/decision-reader/src/**/*.{ts,tsx}",
  "packages/docx-authoring/src/**/*.ts",
  "packages/case-law-ingestion-core/src/**/*.ts",
  "packages/docx-engine/src/**/*.ts",
  "packages/docx-legal-ast/src/**/*.ts",
  "packages/docx-utils/src/**/*.ts",
  "packages/errors/src/**/*.ts",
  "packages/fetch/src/**/*.ts",
  "packages/invoicing/src/**/*.ts",
  "packages/env/src/**/*.ts",
  "packages/legal-morphology/src/**/*.ts",
  "packages/legal-atlas/src/**/*.ts",
  "packages/mojibake/src/**/*.ts",
  "packages/parameter-store/src/**/*.ts",
  "packages/permissions/src/**/*.ts",
  "packages/portable-path/src/**/*.ts",
  "packages/pst-reader/src/**/*.ts",
  "packages/recording-wasm/src/**/*.ts",
  "packages/redis-config/src/**/*.ts",
  "packages/runtime-mode/src/**/*.ts",
  "packages/scan-engine/src/**/*.ts",
  "packages/sanctions/src/**/*.ts",
  "packages/sha256/src/**/*.ts",
  "packages/start-runtime/src/**/*.ts",
  "packages/template-packs/src/**/*.ts",
  "packages/test-policy/src/**/*.ts",
  "packages/test-state/src/**/*.ts",
  "packages/text-normalize/src/**/*.ts",
  "packages/transcript/src/**/*.ts",
  "packages/uuid-codec/src/**/*.ts",
  "packages/workspace-model/src/**/*.ts",
  "packages/workspace-ui/src/**/*.{ts,tsx}",
] as const;

export const RESULT_BOUNDARY_GLOBS = [
  // The page script runs serialised inside a web page and may reference
  // nothing outside itself, so it cannot import better-result; its catches
  // turn a DOM parse that throws into a fallback value.
  "packages/browser-page/src/page-script.ts",
  // Adapter definitions return typed stored-read failures; the existing replay
  // callback protocol consumes those failures through Promise rejection.
  "packages/case-law-ingestion-core/src/stored-raw-reparse-boundary.ts",
  // MCP request handlers translate typed gateway failures into SDK protocol errors.
  "apps/api/src/mcp/server-core.ts",
  // The tools/call callback observer preserves the SDK's result/rejection contract;
  // it records thrown failures and rethrows the original value to the protocol owner.
  "apps/api/src/mcp/observe-tool-call.ts",
  // The OpenAI client consumes its fetch function's failures through Promise
  // rejection, as fetch does: an aborted signal or a refused destination.
  "apps/api/src/lib/openai-compatible/transport.ts",
  // Process startup consumes login refusals through Promise rejection before accepting work.
  "apps/api/src/lib/db/assert-database-login-posture.ts",
  // The HTTP core turns thrown pipeline failures (a malformed body, an unknown
  // route, a hidden feature) into sanitized answers at its error boundary.
  "apps/api/src/http/**/*.ts",
  "apps/api/src/lib/observability/request-lifecycle.ts",
  // Publisher slots preserve their Promise rejection contract for the configured
  // gate, including typed store failures and the caller's abort reason.
  "apps/api/src/lib/rate-limit/publisher-request-gate.ts",
  // A rate-limit stage refunds its charges when a later stage throws.
  "apps/api/src/lib/rate-limit/rate-limit.ts",
  "apps/api/src/lib/auth/feature-access/route.ts",
  "apps/api/src/lib/deployment-feature-route.ts",
  // folio's tool executor reads comments through a bridge that answers with a
  // list; it is the boundary that turns the bridge's throw into a refused call.
  "apps/web/src/components/docx/docx-agent-bridge.ts",
  // React needs the original render error rethrown to the parent boundary and cannot consume a Result.
  "apps/web/src/components/lazy-part.tsx",
  // TanStack Query consumes read failures through queryFn Promise rejection;
  // this adapter translates typed Result errors at that framework boundary.
  "apps/web/src/lib/errors/query-result.ts",
  // TanStack Router consumes a loader's notFound() and failures through
  // Promise rejection; this adapter translates the typed route-resource Result.
  "apps/web/src/lib/errors/route-resource.ts",
  // TanStack Start's SSR callback consumes Response/rejection, not Result.
  // This server entry translates renderer errors into framework failures.
  "apps/web/src/server.ts",
  // Browser startup captures detector installation failures in its outer Result.
  "apps/web/src/lib/analytics/web-hang/web-hang-detector.ts",
  // Better Auth invokes these hooks and consumes rejected APIError values.
  // Better Auth organization hooks reject invalid slug operations through APIError.
  "apps/api/src/lib/auth/organization-slug-hooks.ts",
  "apps/api/src/lib/auth/organization-logo-hooks.ts",
  "apps/api/src/lib/auth/demo-account-hooks.ts",
  "apps/api/src/lib/auth/review-account-plugin.ts",
  "apps/api/src/lib/auth/request-budget-hooks.ts",
  // Better Auth consumes adapter failures through Promise rejection.
  "apps/api/src/lib/auth/organization-membership-writes.ts",
  "apps/api/src/lib/auth/registration-adapter.ts",
  "apps/api/src/lib/auth/address-proof.ts",
  // The OAuth provider consumes a client discovery's refusal as a rejected
  // APIError, which the stale-if-error wrapper passes through unchanged.
  "apps/api/src/lib/auth/cimd-stale-if-error.ts",
  // Better Auth maps a rejected code exchange to its callback error, so the
  // retry wrapper hands the provider's rejection back unchanged.
  "apps/api/src/lib/auth/social-token-exchange.ts",
  // Better Auth consumes an SSO endpoint gate's and the session provenance
  // hook's refusals as rejected APIError values.
  "apps/api/src/lib/auth/scim-provisioning.ts",
  "apps/api/src/lib/auth/sso-sign-in.ts",
  // Better Auth consumes the organization endpoints' SSO refusal as a
  // rejected APIError value.
  "apps/api/src/lib/auth/sso-organization-guard.ts",
  "apps/api/src/lib/auth/sso-organization-guard.ts",
  // Better Auth consumes the OAuth consent and token endpoints'
  // organization refusals (two-factor, AI assistant access) as rejected
  // APIError values.
  "apps/api/src/lib/auth/organization-grant-guard.ts",
  // The OAuth provider answers an extension grant's refusal from the
  // rejected APIError it throws, as the token endpoint's own grants do.
  "apps/api/src/lib/auth/auto-connect-grant.ts",

  "apps/api/src/lib/api-handlers.ts",
  "apps/api/src/handlers/**/routes.ts",
  "apps/api/src/handlers/**/*route.ts",
  "apps/api/src/server.ts",
  "apps/api/src/lib/account-deletion-cleanup-queue.ts",
  // The ZIP async iterator and Node pipeline propagate failures to the worker.
  "apps/api/src/lib/account-export/archive.ts",
  "apps/api/src/lib/account-export/organization-audit-archive.ts",
  "apps/api/src/lib/account-export/queue.ts",
  "apps/api/src/lib/bilingual/run-queue.ts",
  "apps/api/src/lib/uploads/document-naming/worker.ts",
  "apps/api/src/lib/document-processing-queue.ts",
  "apps/api/src/lib/document-review/run-queue.ts",
  "apps/api/src/lib/document-translation/run-queue.ts",
  "apps/api/src/lib/recording-transcription/run-queue.ts",
  "apps/api/src/lib/entity-deletion-cleanup-queue.ts",
  "apps/api/src/lib/entities/deletion-cleanup-request.ts",
  "apps/api/src/lib/file-derivative-queue.ts",
  // BullMQ's worker fetch loop consumes the errors its fetch overrides rethrow.
  "apps/api/src/lib/bullmq-queue.ts",
  // BullMQ retries an attempt only when its processor rejects.
  "apps/api/src/lib/push/push-delivery-worker.ts",
  "apps/api/src/lib/push/timer-activity-worker.ts",
  "apps/api/src/lib/document-deadline-scout-worker.ts",
  "apps/api/src/lib/style-set-package-cleanup-queue.ts",
  "apps/api/src/lib/email/inbound/upload-queue.ts",
  "apps/api/src/lib/tanstack-ai-generate.ts",
  // Answers with tanstack-ai-generate's rejection contract, from the member's
  // computer or the cloud, so its callers handle both alike.
  "apps/api/src/lib/ai-execution/customer-completion.ts",
  // All model engines consume this dispatch proof through a signal or rejection.
  "apps/api/src/lib/rate-limit/model-dispatch-admission.ts",
  // Credential SDKs accept a typed rejection when issuance is unavailable.
  "apps/api/src/lib/synthetic-principal/credential-policy.ts",
  // TanStack consumes this adapter through its Promise rejection contract;
  // structuredOutput cannot return a Result to the SDK.
  "apps/api/src/lib/stella-openrouter-text-adapter.ts",
  // TanStack invokes these server-tool callbacks and turns thrown
  // ChatToolError values into tool failures; it cannot consume Result.err.
  "apps/api/src/handlers/chat/tools/chat-history-tools.ts",
  "apps/api/src/lib/skill-blind-tests/skill-answer-tools.ts",
  // Code mode invokes this read adapter through Promise rejection; the SDK
  // converts its ChatToolError into a script failure and cannot consume Result.
  "apps/api/src/handlers/chat/tools/execute/chat-script-read-boundary.ts",
  // Subprocess IPC edge: catches untrusted stdin deserialization and folio-core
  // throws to serialize closed-list refusals over stdout.
  "apps/api/src/lib/file-scan/docx-parser-worker.ts",
  // Matches folio-core's Promise-rejection contract for both in-process and
  // worker-backed DOCX readers.
  "apps/api/src/lib/file-scan/document-parsers.ts",
  // Handed to TanStack AI as its StreamDurability adapter: the SDK reads an
  // append/read/close failure only from a rejection, and the throw is what
  // rolls back the fenced write transaction.
  "apps/api/src/lib/chat/run-log.ts",
  // Wraps that StreamDurability adapter for a chat turn: the SDK still reads a
  // delivery failure only from a rejection, now carrying its AI error kind.
  "apps/api/src/handlers/chat/chat-delivery-failure.ts",
  // Drizzle rolls back transaction callbacks through rejection; returning a
  // Result would commit their writes instead of preserving the original refusal.
  "apps/api/src/lib/db/transaction-abort.ts",
  // Wraps a script handle's `transaction`, whose callers consume a refused read
  // only through rejection, as they do a failed one; a value would let a script
  // carry on past it.
  "apps/api/src/lib/case-law/read-brake.ts",
  // A deadline around payload reads that reject, as `withTimeout` does: its
  // refusal has to end the run a reader's caller would otherwise carry on.
  "apps/api/src/lib/legal-search/payload-deadline.ts",
  "apps/api/src/lib/workflow-queue.ts",
  // Queue worker entry point: BullMQ consumes the job's rejection, and the
  // run turns every failure into the export row's state.
  "apps/api/src/handlers/data-exports/data-export-worker.ts",
  // An async generator: its consumer learns that a streamed entry ended at
  // the wrong length only from the iteration rejecting.
  "apps/api/src/handlers/data-exports/zip-writer.ts",
  // Adapts admission Results to BullMQ's DelayedError/rejection protocol and
  // reservation callbacks whose rejection rolls back the kickoff transaction.
  "apps/api/src/lib/rate-limit/queued-action-admission.ts",
  "apps/api/src/scripts/**",
  "apps/api/src/handlers/mcp-app-sandbox/**",
  "apps/api/src/handlers/visual-sandbox/**",
  // Lambda invokes these entry points and reports a failure through rejection.
  "apps/visual-preview/src/handler.ts",
  "apps/skill-runner/src/handler.ts",
  // Web worker entry modules. The browser, not our code, invokes the message
  // handler, and a failure has to travel back over `postMessage` instead of
  // returning to a caller that could read a `Result`.
  "apps/web/src/workers/**",
  // Vite dispatches `vite:preloadError` on `window` when a route chunk fails
  // to load; the listener is a framework hook, and its single-reload guard
  // reads `sessionStorage`, which throws by contract when storage is blocked.
  "apps/web/src/lib/preload-error-recovery.ts",
  // Handed to TanStack's connection adapter, which consumes rejections: a
  // refused response travels back as a thrown `APIError`, not as a `Result`.
  "apps/web/src/features/chat/chat-fetch.ts",
  // TanStack Router reads the chat thread loader's redirect and its unchanged
  // load failure only through rejection.
  "apps/web/src/routes/_protected.chat/-thread-scope-redirect-boundary.ts",
  // TanStack's fetch and connection adapters consume Response/rejection;
  // this transport cannot return Result across the SDK callback boundary.
  "packages/chat/src/durable-transport.ts",
  // TanStack AI reads a chat tool's failure only from the error its server
  // function throws; tools keep `Result`s and raise through this one module.
  "apps/api/src/handlers/chat/tools/tool-failure.ts",
  // Timestamp callbacks report failed requests by rejecting.
  "apps/api/src/lib/files/pdf-signing/timestamp-callback.ts",
  // These packages are boundary adapters by design: the runtime turns
  // invalid startup state into fatal exceptions, while the testkit exposes
  // assertion failures to test runners.
  // Fetch-compatible callback used by Better Auth's customFetchImpl. The SDK
  // consumes Response/rejection, so this HTTP boundary cannot return Result.
  "packages/fetch/src/index.ts",
  // The publisher HTTP boundary keeps the fetch-compatible rejection contract;
  // adapters convert its typed failures to Result at their ingestion boundary.
  "packages/case-law-ingestion-core/src/publisher-retry.ts",
  // Moved from apps/api/src/handlers/case-law/ingestion/adapters/; internal
  // pagination/fetch helpers throw AdapterFetchError before converting to
  // Result at the adapter boundary.
  "packages/case-law-adapters/src/at-courts.ts",
  "packages/case-law-adapters/src/pagination.ts",
  "packages/case-law-adapters/src/pl-courts.ts",
  // The CLI entry point catches the dynamic load of the application shell so
  // a checkout without installed packages gets one actionable line; it cannot
  // import the Result library, which is one of the packages that may be missing.
  "packages/cli/src/cli.ts",
  // Protected CLI startup must reject before check work when its network-denying preload is absent.
  "packages/scripts/src/offline-check-startup.ts",
  "packages/start-runtime/src/runtime.ts",
  "packages/ssr-testkit/src/assert-document.ts",
  // The TanStack Start request boundary turns callback throws into responses;
  // test assertions rethrow their original value for Bun to report.
  "packages/start-runtime/src/test-request.ts",
  "packages/property-testing/src/index.ts",
  // wasm-bindgen reports initialization failures and traps through rejection;
  // this adapter converts that runtime contract to a typed Result.
  "packages/scan-engine/src/scan-engine.ts",
  "packages/scan-engine/src/scan-engine.worker.ts",
  // A trap in the HEIC decoder's module surfaces as a thrown
  // WebAssembly.RuntimeError; the adapter turns it into a typed outcome.
  "packages/heic-decoder/src/heic-decoder.ts",
  // So does a trap in the PST reader's module.
  "packages/pst-reader/src/pst-reader.ts",
  // parse5 stops a parse only when a tree adapter callback throws; the
  // budgeted loader throws its own stop and returns it as a typed Result.
  "packages/html/src/bounded.ts",
] as const;

// Declaration files carry no runtime code. The lint ignores them outright, so
// only the ratchet and the enrolment check need them excluded here.
export const DECLARATION_FILE_GLOB = "**/*.d.ts";

// Non-authored source and test surfaces do not carry migration debt. Keep the
// lint override and ratchet exclusion derived from this same list so generated
// output cannot be enabled by one guard while skipped by the other.
export const RESULT_CONVENTION_EXCLUDE_GLOBS = [
  ...RESULT_BOUNDARY_GLOBS,
  "apps/api/evals/**",
  "apps/api/src/tests/**",
  "**/*.test.*",
  "**/*.spec.*",
  "**/__tests__/**",
  "**/__fixtures__/**",
  "**/*.gen.*",
  DECLARATION_FILE_GLOB,
] as const;

export type ResultBoundaryOptOut = {
  /** One line, or the word "unreviewed" when nobody has looked yet. */
  reason: string;
  /** An enrolment unit path, as scripts/check-result-boundary-enrolment.ts derives it. */
  unit: string;
};

// Directories inside `apps/<name>/src` or `packages/<name>/src` that have NOT
// joined the convention. Enrolment is the default:
// scripts/check-result-boundary-enrolment.ts fails on a directory that is
// neither enabled above nor listed here, so a new app, package, or feature
// directory cannot skip the convention by being forgotten. It also fails on an
// entry whose directory is enabled or gone, so the table can only shrink.
//
// The seed below is the state of the tree on the day apps/web joined: every
// entry reads "unreviewed" because that is the truth — these directories carry
// throw/try-catch debt the ratchet counters are walking down, and no one has
// argued that any of them is a genuine boundary. Replace a reason when the
// answer is something else; delete the entry when the directory reaches zero.
export const RESULT_CONVENTION_OPT_OUTS = [
  { reason: "unreviewed", unit: "apps/api/src" },
  { reason: "unreviewed", unit: "apps/api/src/agent-auth" },
  { reason: "unreviewed", unit: "apps/api/src/db" },
  { reason: "unreviewed", unit: "apps/api/src/db/schema" },
  { reason: "unreviewed", unit: "apps/api/src/dev" },
  { reason: "unreviewed", unit: "apps/api/src/handlers/ai-autocomplete" },
  { reason: "unreviewed", unit: "apps/api/src/handlers/api-keys" },
  { reason: "unreviewed", unit: "apps/api/src/handlers/case-law" },
  { reason: "unreviewed", unit: "apps/api/src/handlers/catalogue" },
  { reason: "unreviewed", unit: "apps/api/src/handlers/chat" },
  { reason: "unreviewed", unit: "apps/api/src/handlers/document-reviews" },
  { reason: "unreviewed", unit: "apps/api/src/handlers/external-preview" },
  { reason: "unreviewed", unit: "apps/api/src/handlers/feedback" },
  { reason: "unreviewed", unit: "apps/api/src/handlers/fields" },
  { reason: "unreviewed", unit: "apps/api/src/handlers/hosted-usage-webhook" },
  { reason: "unreviewed", unit: "apps/api/src/handlers/invoices" },
  { reason: "unreviewed", unit: "apps/api/src/handlers/legislation" },
  { reason: "unreviewed", unit: "apps/api/src/handlers/lists" },
  { reason: "unreviewed", unit: "apps/api/src/handlers/mcp-connectors" },
  { reason: "unreviewed", unit: "apps/api/src/handlers/playbooks" },
  { reason: "unreviewed", unit: "apps/api/src/handlers/properties" },
  { reason: "unreviewed", unit: "apps/api/src/handlers/rates" },
  { reason: "unreviewed", unit: "apps/api/src/handlers/sharepoint" },
  { reason: "unreviewed", unit: "apps/api/src/handlers/signals" },
  { reason: "unreviewed", unit: "apps/api/src/handlers/skills" },
  { reason: "unreviewed", unit: "apps/api/src/handlers/style-sets" },
  { reason: "unreviewed", unit: "apps/api/src/handlers/templates" },
  { reason: "unreviewed", unit: "apps/api/src/handlers/time-entries" },
  { reason: "unreviewed", unit: "apps/api/src/handlers/view-templates" },
  { reason: "unreviewed", unit: "apps/api/src/handlers/views" },
  { reason: "unreviewed", unit: "apps/api/src/handlers/workspaces" },
  { reason: "unreviewed", unit: "apps/api/src/lib" },
  { reason: "unreviewed", unit: "apps/api/src/lib/agent-skills" },
  { reason: "unreviewed", unit: "apps/api/src/lib/analytics" },
  { reason: "unreviewed", unit: "apps/api/src/lib/bilingual" },
  { reason: "unreviewed", unit: "apps/api/src/lib/business-registries" },
  { reason: "unreviewed", unit: "apps/api/src/lib/case-law" },
  { reason: "unreviewed", unit: "apps/api/src/lib/chat" },
  { reason: "unreviewed", unit: "apps/api/src/lib/corpus-index" },
  { reason: "unreviewed", unit: "apps/api/src/lib/db" },
  { reason: "unreviewed", unit: "apps/api/src/lib/deepl" },
  { reason: "unreviewed", unit: "apps/api/src/lib/docx" },
  { reason: "unreviewed", unit: "apps/api/src/lib/email" },
  { reason: "unreviewed", unit: "apps/api/src/lib/entities" },
  { reason: "unreviewed", unit: "apps/api/src/lib/entity-versions" },
  { reason: "unreviewed", unit: "apps/api/src/lib/errors" },
  { reason: "unreviewed", unit: "apps/api/src/lib/file-scan" },
  { reason: "unreviewed", unit: "apps/api/src/lib/files" },
  { reason: "unreviewed", unit: "apps/api/src/lib/flows" },
  { reason: "unreviewed", unit: "apps/api/src/lib/health" },
  { reason: "unreviewed", unit: "apps/api/src/lib/hosted-usage-provider" },
  { reason: "unreviewed", unit: "apps/api/src/lib/legal-search" },
  { reason: "unreviewed", unit: "apps/api/src/lib/mcp-upstream" },
  { reason: "unreviewed", unit: "apps/api/src/lib/ocr-local" },
  { reason: "unreviewed", unit: "apps/api/src/lib/rate-limit" },
  { reason: "unreviewed", unit: "apps/api/src/lib/scheduler" },
  { reason: "unreviewed", unit: "apps/api/src/lib/scouts" },
  { reason: "unreviewed", unit: "apps/api/src/lib/search" },
  { reason: "unreviewed", unit: "apps/api/src/lib/signals" },
  { reason: "unreviewed", unit: "apps/api/src/lib/tasks" },
  { reason: "unreviewed", unit: "apps/api/src/lib/templates" },
  { reason: "unreviewed", unit: "apps/api/src/lib/web-search" },
  { reason: "unreviewed", unit: "apps/api/src/lib/workflow" },
  { reason: "unreviewed", unit: "apps/api/src/mcp" },
  { reason: "unreviewed", unit: "packages/mcp-apps/src" },
  { reason: "unreviewed", unit: "apps/api/src/mcp/gateway" },
  { reason: "unreviewed", unit: "apps/collab/src" },
  { reason: "unreviewed", unit: "apps/desktop/src/clipboard" },
  { reason: "unreviewed", unit: "apps/desktop/src/i18n" },
  { reason: "unreviewed", unit: "apps/desktop/src/mainview" },
  { reason: "unreviewed", unit: "apps/desktop/src/shared" },
  { reason: "unreviewed", unit: "apps/desktop/src/telemetry" },
  {
    reason:
      "Chrome extension worker and popup: chrome.* APIs fail by rejection and the injected page script cannot import better-result; the worker turns failures into protocol error codes at its message boundary. Enrol once chrome.* calls sit behind Result.tryPromise.",
    unit: "apps/extension/src/entrypoints",
  },
  {
    reason:
      "Chrome extension offscreen document: its chrome.runtime message listener is the runtime boundary, answering the worker with typed reads. Enrol together with apps/extension/src/entrypoints.",
    unit: "apps/extension/src/entrypoints/offscreen",
  },
  {
    reason:
      "Chrome extension popup: DOM lookups and chrome.* calls are the runtime boundary. Enrol together with apps/extension/src/entrypoints.",
    unit: "apps/extension/src/entrypoints/popup",
  },
  {
    reason:
      "Chrome extension library: tab-executor is the boundary that maps chrome.* rejections to protocol error codes. Enrol once chrome.* calls sit behind Result.tryPromise.",
    unit: "apps/extension/src/lib",
  },
  {
    reason:
      "Shared page code of the browser hosts, moved here from the extension library unchanged. Enrol it with that library; the page script itself is a boundary module.",
    unit: "packages/browser-page/src",
  },
  { reason: "unreviewed", unit: "apps/landing/src" },
  { reason: "unreviewed", unit: "apps/landing/src/components" },
  { reason: "unreviewed", unit: "apps/landing/src/components/react" },
  { reason: "unreviewed", unit: "apps/landing/src/data" },
  { reason: "unreviewed", unit: "apps/landing/src/data/products" },
  { reason: "unreviewed", unit: "apps/landing/src/i18n" },
  { reason: "unreviewed", unit: "apps/landing/src/integrations" },
  { reason: "unreviewed", unit: "apps/landing/src/lib" },
  { reason: "unreviewed", unit: "apps/landing/src/pages" },
  { reason: "unreviewed", unit: "apps/landing/src/pages/images" },
  { reason: "unreviewed", unit: "apps/legal-atlas-runner/src" },
  { reason: "unreviewed", unit: "apps/legal-atlas-runner/src/runners" },
  { reason: "unreviewed", unit: "apps/mobile/src" },
  { reason: "unreviewed", unit: "apps/mobile/src/app" },
  { reason: "unreviewed", unit: "apps/mobile/src/app/(tabs)" },
  { reason: "unreviewed", unit: "apps/mobile/src/components" },
  {
    reason:
      "Outlook add-in adapters and entry scripts: api.ts and outlook.ts reject with typed errors that the hooks consume through Result.tryPromise, and the entry scripts catch Office.js startup failures. Enrol once those adapters return Result.",
    unit: "apps/outlook/src",
  },
  {
    reason:
      "Outlook hooks turn adapter rejections into task pane state through Result.tryPromise, and a stale mail item rejects inside that wrapper. Enrol together with apps/outlook/src.",
    unit: "apps/outlook/src/hooks",
  },
  {
    reason:
      "Office.js and API client adapters: office.ts reads callback APIs that fail by throwing, and outlook-api-client.ts rejects with typed errors its callers wrap in Result.tryPromise. Enrol together with apps/outlook/src.",
    unit: "apps/outlook/src/lib",
  },
  { reason: "unreviewed", unit: "apps/playground/src" },
  {
    reason:
      "Case-law adapters throw AdapterFetchError across internal fetch/pagination helpers before converting to Result at the ingestion boundary; enroll once converted to Result.",
    unit: "packages/case-law-adapters/src",
  },
  { reason: "unreviewed", unit: "apps/web/src" },
  { reason: "unreviewed", unit: "apps/web/src/components" },
  { reason: "unreviewed", unit: "apps/web/src/components/ai-suggestions" },
  { reason: "unreviewed", unit: "apps/web/src/components/auth" },
  { reason: "unreviewed", unit: "apps/web/src/components/autocomplete" },
  { reason: "unreviewed", unit: "apps/web/src/components/chat" },
  { reason: "unreviewed", unit: "apps/web/src/components/dev" },
  { reason: "unreviewed", unit: "apps/web/src/components/docx" },
  { reason: "unreviewed", unit: "apps/web/src/components/inspector" },
  { reason: "unreviewed", unit: "apps/web/src/components/office" },
  { reason: "unreviewed", unit: "apps/web/src/components/pdf" },
  { reason: "unreviewed", unit: "apps/web/src/components/templates" },
  { reason: "unreviewed", unit: "apps/web/src/components/usage" },
  { reason: "unreviewed", unit: "apps/web/src/components/versions" },
  { reason: "unreviewed", unit: "apps/web/src/components/workspaces" },
  { reason: "unreviewed", unit: "apps/web/src/features/case-law" },
  { reason: "unreviewed", unit: "apps/web/src/features/chat" },
  { reason: "unreviewed", unit: "apps/web/src/features/statutes" },
  { reason: "unreviewed", unit: "apps/web/src/features/style-sets" },
  { reason: "unreviewed", unit: "apps/web/src/hooks" },
  { reason: "unreviewed", unit: "apps/web/src/i18n" },
  { reason: "unreviewed", unit: "apps/web/src/lib" },
  { reason: "unreviewed", unit: "apps/web/src/lib/account" },
  { reason: "unreviewed", unit: "apps/web/src/lib/analytics" },
  { reason: "unreviewed", unit: "apps/web/src/lib/anonymize" },
  { reason: "unreviewed", unit: "apps/web/src/lib/contacts" },
  { reason: "unreviewed", unit: "apps/web/src/lib/errors" },
  { reason: "unreviewed", unit: "apps/web/src/lib/files" },
  { reason: "unreviewed", unit: "apps/web/src/lib/knowledge" },
  { reason: "unreviewed", unit: "apps/web/src/lib/organization" },
  { reason: "unreviewed", unit: "apps/web/src/lib/pdf" },
  { reason: "unreviewed", unit: "apps/web/src/lib/workspaces" },
  { reason: "unreviewed", unit: "apps/web/src/routes" },
  { reason: "unreviewed", unit: "apps/web/src/routes/_protected.chat" },
  { reason: "unreviewed", unit: "apps/web/src/routes/_protected.contacts" },
  { reason: "unreviewed", unit: "apps/web/src/routes/_protected.inbox" },
  { reason: "unreviewed", unit: "apps/web/src/routes/knowledge" },
  { reason: "unreviewed", unit: "apps/web/src/routes/_protected.settings" },
  { reason: "unreviewed", unit: "apps/web/src/routes/_protected.workspaces" },
  { reason: "unreviewed", unit: "apps/web/src/routes/auth" },
  { reason: "unreviewed", unit: "apps/web/src/routes/law" },
  { reason: "unreviewed", unit: "apps/web/src/routes/onboarding" },
  { reason: "unreviewed", unit: "packages/agent-engine/src" },
  { reason: "unreviewed", unit: "packages/anonymize-chat/src" },
  { reason: "unreviewed", unit: "packages/api-contract/src" },
  { reason: "unreviewed", unit: "packages/boe/src" },
  { reason: "unreviewed", unit: "packages/business-registries/src" },
  { reason: "unreviewed", unit: "packages/chat/src" },
  { reason: "unreviewed", unit: "packages/cli/src" },
  { reason: "unreviewed", unit: "packages/collation/src" },
  { reason: "unreviewed", unit: "packages/infosoud/src" },
  { reason: "unreviewed", unit: "packages/legal-ast/src" },
  { reason: "unreviewed", unit: "packages/locales/src" },
  { reason: "unreviewed", unit: "packages/money/src" },
  { reason: "unreviewed", unit: "packages/property-testing/src" },
  { reason: "unreviewed", unit: "packages/scripts/src" },
  { reason: "unreviewed", unit: "packages/skills/src" },
  { reason: "unreviewed", unit: "packages/ssr-kit/src" },
  { reason: "unreviewed", unit: "packages/stable-stringify/src" },
  { reason: "unreviewed", unit: "packages/template-conditions/src" },
  { reason: "unreviewed", unit: "packages/ui/src" },
  { reason: "unreviewed", unit: "packages/user-agent/src" },
] as const satisfies readonly ResultBoundaryOptOut[];

let resultConventionExcludeGlobs: Bun.Glob[] | undefined;
let resultConventionSourceGlobs: Bun.Glob[] | undefined;

const getResultConventionExcludeGlobs = () => {
  resultConventionExcludeGlobs ??= RESULT_CONVENTION_EXCLUDE_GLOBS.map(
    (glob) => new Bun.Glob(glob),
  );
  return resultConventionExcludeGlobs;
};

const getResultConventionSourceGlobs = () => {
  resultConventionSourceGlobs ??= RESULT_CONVENTION_SOURCE_GLOBS.map(
    (glob) => new Bun.Glob(glob),
  );
  return resultConventionSourceGlobs;
};

export const isResultConventionSourceFile = (file: string): boolean =>
  getResultConventionSourceGlobs().some((glob) => glob.match(file));

export const isResultConventionExcludedFile = (file: string): boolean =>
  getResultConventionExcludeGlobs().some((glob) => glob.match(file));
