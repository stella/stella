import runMatterVisibility from "../agent/matter-visibility.flow";
import { CORE_WORKFLOW } from "../core/workflows";
import { test } from "../helpers/member-test";
import { createTestWorkspace, deleteTestWorkspace } from "../helpers/workspace";

test(
  "matter visibility requires confirmation to widen and persists across tabs",
  { tag: CORE_WORKFLOW.visibility },
  async ({ page, request, member, browserErrors }) => {
    const assignedMatter = await createTestWorkspace(request, "Assigned", {
      memberUserIds: [member.userId],
    });
    try {
      await runMatterVisibility({
        page,
        browserErrors,
        member: { api: member.api, assignedMatter },
      });
    } finally {
      await deleteTestWorkspace(request, assignedMatter.id);
    }
  },
);
