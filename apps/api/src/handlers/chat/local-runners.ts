import { Result } from "better-result";

import {
  type ChatLocalHarnessReadiness,
  type ChatLocalLinkedFolderReadiness,
  type ChatLocalRunReadiness,
  isChatLocalRunHarness,
} from "@stll/api-contract/chat-run-target";
import { DESKTOP_RUNNER_FEATURE_ID } from "@stll/api-contract/desktop-runner";

import { readDesktopAIActionPolicy } from "@/api/lib/ai-execution/desktop-ai-actions";
import { ACCOUNT_ACCESS, createSafeRootHandler } from "@/api/lib/api-handlers";
import type { HandlerConfig } from "@/api/lib/api-handlers";
import { loadFeatureAccessSnapshot } from "@/api/lib/auth/feature-access/context";
import { readLocalRunApprovalCeiling } from "@/api/lib/chat/local-run-approval-ceiling";
import type { DesktopRunnerControl } from "@/api/lib/desktop-runner/control";
import { getDesktopRunnerControl } from "@/api/lib/desktop-runner/runtime";
import { isFeatureEnabled } from "@/api/lib/feature-access/policy";

const config = {
  effect: "unverified",
  contract: "patch",
  // Whoever may send a chat turn may see where it can run; the answer
  // describes only the member's own computers.
  permissions: { chat: ["create"] },
  accountAccess: ACCOUNT_ACCESS.sandbox,
  mcp: { type: "internal", reason: "assistant_chat" },
} satisfies HandlerConfig;

/** One answer type for every branch, so the route infers the whole union. */
const answer = (readiness: ChatLocalRunReadiness) => Result.ok(readiness);

type LocalRunnersDependencies = {
  control: () => Pick<DesktopRunnerControl, "readMemberRunners">;
};

/**
 * The member's computers and what each harness a chat turn can run on last
 * reported (ready with its models, sign-in needed, limited until a time, not
 * installed), and the most the organization lets a turn do without asking.
 * `hidden` when the member cannot run chat turns on a computer, so the
 * composer offers no computer; `organization_off` when the organization keeps
 * AI off members' computers. The ceiling still holds turns on stella's
 * models.
 */
export const createLocalRunnersEndpoint = (
  dependencies?: LocalRunnersDependencies,
) =>
  createSafeRootHandler(config, async function* ({ safeDb, session, user }) {
    const owner = {
      userId: user.id,
      organizationId: session.activeOrganizationId,
    };
    const snapshot = yield* Result.await(
      loadFeatureAccessSnapshot({ safeDb, ...owner }),
    );
    // The ceiling holds turns on stella's models too, so every member reads it.
    const maxApprovals = yield* Result.await(
      readLocalRunApprovalCeiling(safeDb, owner.organizationId),
    );
    if (!isFeatureEnabled(snapshot, DESKTOP_RUNNER_FEATURE_ID, owner)) {
      return answer({ status: "hidden", maxApprovals });
    }
    // An organization that keeps AI off members' computers keeps chat off
    // them too, read with the reader the AI action owner uses.
    const policy = yield* Result.await(
      readDesktopAIActionPolicy(safeDb, owner.organizationId),
    );
    if (policy === "off") {
      return answer({ status: "organization_off", maxApprovals });
    }
    const control =
      dependencies?.control() ?? getDesktopRunnerControl().control;
    const runners = await control.readMemberRunners({ owner });
    if (runners.isErr()) {
      return Result.err(runners.error);
    }
    const enabled: ChatLocalRunReadiness = {
      status: "enabled",
      runners: runners.value.map((runner) => ({
        desktopId: runner.desktopId,
        appVersion: runner.appVersion,
        connected: runner.connected,
        lastSeenAt: runner.lastSeenAt.toISOString(),
        harnesses: runner.harnesses.flatMap(
          (report): ChatLocalHarnessReadiness[] =>
            isChatLocalRunHarness(report.id)
              ? [{ ...report, id: report.id }]
              : [],
        ),
        linkedFolders: runner.linkedFolders.map(
          (folder): ChatLocalLinkedFolderReadiness => ({
            ...folder,
            approval: runner.approvedFolderIds.includes(folder.id)
              ? "approved"
              : "pending",
          }),
        ),
      })),
      maxApprovals,
    };
    return answer(enabled);
  });

export default createLocalRunnersEndpoint();
