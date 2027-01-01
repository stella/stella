import { Result } from "better-result";
import * as v from "valibot";

import { SEARCH_PREVIEW_EXCERPT_MAX_LENGTH } from "@stll/api-contract/limits";
import { classifyFailure } from "@stll/errors";
import { isDecisionIdentifier } from "@stll/legal-ast/decision-identifier";

import type { ScopedDb } from "@/api/db/safe-db-types";
import { readPublicDecisionBody } from "@/api/handlers/case-law/decisions/get";
import { searchProvenanceError } from "@/api/handlers/search/provenance-error";
import { ACCOUNT_ACCESS, createSafeRootHandler } from "@/api/lib/api-handlers";
import type { HandlerConfig } from "@/api/lib/api-handlers";
import { caseLawPublicReadDb } from "@/api/lib/case-law-public-read-db";
import type { CaseLawPublicReadDb } from "@/api/lib/case-law-public-read-db";
import { ArtefactProvenanceDecodeError } from "@/api/lib/chat/artefact-provenance";
import { abortTransaction } from "@/api/lib/db/transaction-abort";
import { HandlerError } from "@/api/lib/errors/tagged-errors";
import { runWithPublicReadScope } from "@/api/lib/legal-search/public-read-timeout-context";
import { LIMITS } from "@/api/lib/limits";
import { readSearchPreview } from "@/api/lib/search/preview";
import type { CaseLawPreviewReader } from "@/api/lib/search/preview";
import { GLOBAL_SEARCH_RESULT_TYPES } from "@/api/lib/search/types";
import { decisionIndexText } from "@/api/mcp/case-law-decision-outline";

export const searchPreviewBodySchema = v.object({
  query: v.pipe(v.string(), v.maxLength(LIMITS.searchQueryMaxLength)),
  resultId: v.pipe(v.string(), v.uuid()),
  /** The hit's own excerpt: a decision's preview looks there first. */
  excerpt: v.optional(
    v.pipe(v.string(), v.maxLength(SEARCH_PREVIEW_EXCERPT_MAX_LENGTH)),
  ),
  type: v.picklist(GLOBAL_SEARCH_RESULT_TYPES),
});

const config = {
  effect: "unverified",
  contract: "patch",
  permissions: { workspace: ["read"] },
  accountAccess: ACCOUNT_ACCESS.sandbox,
  contentDelivery: {
    type: "public",
    reason: "Returns an excerpt of published court collection text.",
  },
  mcp: { type: "internal", reason: "search_ui" },
  access: "read",
  body: searchPreviewBodySchema,
} satisfies HandlerConfig;

/** What the store may take of a preview; past it the hit's excerpt is shown. */
const PREVIEW_STORE_TIMEOUT_MS = 2000;
/** The longest one public-corpus statement of a preview may run. */
const PREVIEW_STATEMENT_BUDGET_MS = 2000;

/** Reads a decision for its preview as the decision page reads it. */
export const decisionPreviewReader =
  (
    caseLawDb: CaseLawPublicReadDb,
    storeTimeoutMs = PREVIEW_STORE_TIMEOUT_MS,
  ): CaseLawPreviewReader =>
  async (decisionId) => {
    const read = await readPublicDecisionBody({
      caseLawDb,
      decisionId,
      storeTimeoutMs,
    });
    if (read === null) {
      return null;
    }
    const { decision, text } = read;
    return {
      caseNumber: decision.caseNumber,
      court: decision.court,
      ecli: decision.ecli,
      identifiers: Array.isArray(decision.identifiers)
        ? decision.identifiers
            .filter(isDecisionIdentifier)
            .map(({ value }) => value)
        : [],
      text:
        text.type === "shown"
          ? { type: "shown", text: decisionIndexText(text.read) }
          : text,
    };
  };

type SearchPreviewHandlerOptions = {
  query: Parameters<typeof readSearchPreview>[0];
  scopedDb: ScopedDb;
  readPreview?: typeof readSearchPreview;
  caseLawDb?: CaseLawPublicReadDb;
  /** The request's own: a preview nobody waits for stops its reads. */
  signal?: AbortSignal;
};

export const searchPreviewHandler = async ({
  query,
  scopedDb,
  readPreview = readSearchPreview,
  caseLawDb = caseLawPublicReadDb,
  signal,
}: SearchPreviewHandlerOptions) => {
  const read = async () =>
    await readPreview(query, scopedDb, {
      readDecisionText: decisionPreviewReader(caseLawDb),
    });
  const scoped =
    query.type === "case-law"
      ? await runWithPublicReadScope(
          { budgetMs: PREVIEW_STATEMENT_BUDGET_MS, signal },
          read,
        )
      : Result.ok(await read());
  if (scoped.isErr()) {
    return abortTransaction(scoped.error);
  }
  const preview = scoped.value;
  if (preview.isErr()) {
    if (ArtefactProvenanceDecodeError.is(preview.error)) {
      return Result.err(searchProvenanceError(preview.error));
    }
    return Result.err(
      classifyFailure(
        new HandlerError({
          status: 500,
          message: "Search results could not be read",
          cause: preview.error,
        }),
        "tagged_failure",
      ),
    );
  }
  if (preview.value === null) {
    return Result.err(
      new HandlerError({
        status: 404,
        code: "not_found",
        message: "Search result not found",
      }),
    );
  }
  return Result.ok(preview.value);
};

const searchPreviewEndpoint = createSafeRootHandler(
  config,
  async function* ({
    body,
    getActiveWorkspaceIds,
    request,
    scopedDb,
    session,
    user,
  }) {
    const activeWorkspaceIds = yield* Result.await(
      Result.tryPromise(async () => await getActiveWorkspaceIds()),
    );
    return yield* Result.await(
      Result.tryPromise(
        async () =>
          await searchPreviewHandler({
            query: {
              query: body.query,
              resultId: body.resultId,
              excerpt: body.excerpt,
              type: body.type,
              organizationId: session.activeOrganizationId,
              userId: user.id,
              accessibleWorkspaceIds: activeWorkspaceIds,
            },
            scopedDb,
            signal: request.signal,
          }),
      ),
    );
  },
);

export default searchPreviewEndpoint;
