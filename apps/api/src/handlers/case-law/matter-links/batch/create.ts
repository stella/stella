import { Result } from "better-result";
import * as v from "valibot";

import { linkDecisionsToMatter } from "@/api/handlers/case-law/matter-links/link-writes";
import type { MatterLinkAddressesReader } from "@/api/handlers/case-law/matter-links/link-writes";
import { ACCOUNT_ACCESS, createSafeHandler } from "@/api/lib/api-handlers";
import type { WorkspaceHandlerConfig } from "@/api/lib/api-handlers";
import { readSavedAddressesOpenedByEach } from "@/api/lib/case-law/saved-decision-address-reads";
import { resourceIdSchema } from "@/api/lib/custom-schema";
import { LIMITS } from "@/api/lib/limits";

export const createMatterLinksBatchBodySchema = v.strictObject({
  items: v.pipe(
    v.array(
      v.strictObject({
        decisionId: resourceIdSchema("caseLawDecision"),
        note: v.exactOptional(
          v.nullable(v.pipe(v.string(), v.maxLength(2000))),
        ),
      }),
    ),
    v.minLength(1),
    v.maxLength(LIMITS.caseLawMatterLinksPerWorkspace),
  ),
});

const config = {
  effect: "write",
  contract: "patch",
  idempotency: { type: "replay" },
  description:
    "Link a selection of case-law decisions to the current matter in one " +
    "call, each with an optional note. Best effort and idempotent: the " +
    "response reports every decision asked for, under `linked` (newly " +
    "pinned), `existing` (already pinned, returned unchanged with the note " +
    "recorded earlier) or `rejected` with a reason — `not_found` for a " +
    "decision that is not in the corpus, `limit` for one that would push the " +
    "matter past its maximum number of links. A decision already pinned " +
    "never counts against that maximum. The whole call is one transaction: " +
    "either every link it reports lands, or none does. Repeat the call with " +
    "the same items safely; the second call reports them as `existing`. At " +
    "most as many items as the matter may hold links.",
  permissions: { entity: ["create"] },
  accountAccess: ACCOUNT_ACCESS.sandbox,
  mcp: {
    type: "capability",
    reason: "legal_corpus_admin",
    consumesServices: false,
  },
  body: createMatterLinksBatchBodySchema,
} satisfies WorkspaceHandlerConfig;

/** The handler, with the read of the public corpus supplied. */
export const createCreateMatterLinksBatch = ({
  readAddresses = async (ids) => await readSavedAddressesOpenedByEach(ids),
}: { readAddresses?: MatterLinkAddressesReader } = {}) =>
  createSafeHandler(
    config,
    async function* ({ body, recordAuditEvent, scopedDb, user, workspaceId }) {
      // One transaction for the whole selection: the cap is counted, decided
      // and spent under one per-matter lock, so two callers pinning near the
      // cap cannot both find room for the same remaining slots.
      const outcome = yield* Result.await(
        Result.tryPromise(async () => {
          const addresses = await readAddresses(
            body.items.map(({ decisionId }) => decisionId),
          );
          return await scopedDb(
            async (tx) =>
              await linkDecisionsToMatter({
                tx,
                workspaceId,
                userId: user.id,
                items: body.items,
                recordAuditEvent,
                addresses,
              }),
          );
        }),
      );

      return Result.ok(outcome);
    },
  );

export default createCreateMatterLinksBatch();
