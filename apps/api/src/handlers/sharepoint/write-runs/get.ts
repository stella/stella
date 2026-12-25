import { Result } from "better-result";
import { and, eq } from "drizzle-orm";

import {
  SHAREPOINT_REFUSAL_CODE,
  SHAREPOINT_WRITE_RUN_STATUS,
} from "@stll/api-contract/sharepoint";

import { sharepointWriteRuns } from "@/api/db/schema";
import { readDocumentLink } from "@/api/handlers/sharepoint/file-links";
import { documentLinkView } from "@/api/handlers/sharepoint/links/link-view";
import {
  ACCOUNT_ACCESS,
  createSafeHandler,
  type WorkspaceHandlerConfig,
} from "@/api/lib/api-handlers";
import { resourceIdSchema, workspaceParams } from "@/api/lib/custom-schema";
import { HandlerError } from "@/api/lib/errors/tagged-errors";

const config = {
  effect: "read",
  contract: "patch",
  description:
    "Read one background write to SharePoint the caller started with " +
    "sharepoint.links.create or sharepoint.links.push. queued and running mean " +
    "it goes on: read it again. completed gives the outcome, refused the error " +
    "that stopped it. unknown means it stopped without an answer: the file may " +
    "or may not hold the version and nothing repeats the write, so look at the " +
    "file or read the link before starting another. link is the document's " +
    "SharePoint link as it stands now, null when it has none.",
  permissions: { workspace: ["read"] },
  accountAccess: ACCOUNT_ACCESS.sandbox,
  access: "read",
  mcp: {
    type: "capability",
    reason: "document_processing",
    readClass: "tenant",
    consumesServices: false,
  },
  params: workspaceParams({ runId: resourceIdSchema("sharepointWriteRun") }),
} satisfies WorkspaceHandlerConfig;

const getSharepointWriteRun = createSafeHandler(
  config,
  async function* ({ params: { runId }, safeDb, user, workspaceId }) {
    const found = yield* Result.await(
      safeDb(async (tx) => {
        const rows = await tx
          .select({
            id: sharepointWriteRuns.id,
            entityId: sharepointWriteRuns.entityId,
            kind: sharepointWriteRuns.kind,
            status: sharepointWriteRuns.status,
            outcome: sharepointWriteRuns.outcome,
            errorHttpCode: sharepointWriteRuns.errorHttpCode,
            errorCode: sharepointWriteRuns.errorCode,
            errorMessage: sharepointWriteRuns.errorMessage,
            errorHint: sharepointWriteRuns.errorHint,
            createdAt: sharepointWriteRuns.createdAt,
            startedAt: sharepointWriteRuns.startedAt,
            finishedAt: sharepointWriteRuns.finishedAt,
          })
          .from(sharepointWriteRuns)
          .where(
            and(
              eq(sharepointWriteRuns.id, runId),
              eq(sharepointWriteRuns.workspaceId, workspaceId),
              eq(sharepointWriteRuns.requestedBy, user.id),
            ),
          )
          .limit(1);
        const run = rows.at(0);
        return run === undefined
          ? null
          : {
              run,
              link: await readDocumentLink(tx, {
                workspaceId,
                entityId: run.entityId,
              }),
            };
      }),
    );
    if (found === null) {
      return Result.err(
        new HandlerError({
          status: 404,
          code: SHAREPOINT_REFUSAL_CODE.writeRunNotFound,
          message: "You started no such write to SharePoint in this matter",
        }),
      );
    }
    const { errorHttpCode, errorCode, errorMessage, errorHint, ...run } =
      found.run;
    return Result.ok({
      run: {
        ...run,
        error:
          run.status === SHAREPOINT_WRITE_RUN_STATUS.refused
            ? {
                status: errorHttpCode,
                code: errorCode,
                message: errorMessage,
                hint: errorHint,
              }
            : null,
      },
      link: found.link === null ? null : documentLinkView(found.link),
    });
  },
);

export default getSharepointWriteRun;
