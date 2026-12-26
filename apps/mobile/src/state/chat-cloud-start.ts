import { Result } from "better-result";
import * as v from "valibot";

import {
  type ChatCloudStart,
  chatCloudStart,
} from "@stll/api-contract/chat-local-run-state";
import {
  CHAT_LOCAL_FOLDER_APPROVALS,
  CHAT_LOCAL_RUN_APPROVAL_CEILINGS,
  type ChatLastRunOn,
  type ChatLocalHarnessReadiness,
  type ChatLocalRunReadiness,
  isChatLocalRunHarness,
} from "@stll/api-contract/chat-run-target";
import {
  DESKTOP_RUNNER_DEFAULT_APPROVAL_MODE,
  desktopRunnerHarnessReportSchema,
  desktopRunnerLinkedFolderSchema,
} from "@stll/api-contract/desktop-runner";

import type { Fetch } from "@/connection/http";
import type { AccessTokenSource } from "@/connection/session";

import { requestApi } from "./api-request";

const maxApprovals = v.picklist(CHAT_LOCAL_RUN_APPROVAL_CEILINGS);

const localRunReadinessSchema = v.variant("status", [
  v.object({ status: v.literal("hidden"), maxApprovals }),
  v.object({ status: v.literal("organization_off"), maxApprovals }),
  v.object({
    status: v.literal("enabled"),
    maxApprovals,
    runners: v.array(
      v.object({
        desktopId: v.string(),
        appVersion: v.string(),
        connected: v.boolean(),
        lastSeenAt: v.string(),
        harnesses: v.pipe(
          v.array(desktopRunnerHarnessReportSchema),
          v.transform((reports) =>
            reports.flatMap((report): ChatLocalHarnessReadiness[] =>
              isChatLocalRunHarness(report.id)
                ? [{ ...report, id: report.id }]
                : [],
            ),
          ),
        ),
        linkedFolders: v.array(
          v.object({
            ...desktopRunnerLinkedFolderSchema.entries,
            approval: v.picklist(CHAT_LOCAL_FOLDER_APPROVALS),
          }),
        ),
      }),
    ),
  }),
]) satisfies v.GenericSchema<unknown, ChatLocalRunReadiness>;

type ReadCloudStartOptions = {
  fetch: Fetch;
  /** The member's last choice, which the server did not take. */
  remembered: Extract<ChatLastRunOn, { kind: "local" }>;
  source: AccessTokenSource;
};

/** Why a new chat starts in the cloud and not where its member last chose. */
export const readCloudStart = async ({
  fetch,
  remembered,
  source,
}: ReadCloudStartOptions): Promise<ChatCloudStart | null> => {
  const readiness = await requestApi({
    fetch,
    path: "/v1/chat/local-runners",
    schema: localRunReadinessSchema,
    source,
  });
  return chatCloudStart(
    { ...remembered, approvals: DESKTOP_RUNNER_DEFAULT_APPROVAL_MODE },
    Result.isError(readiness) ? "check_failed" : readiness.value,
  );
};
