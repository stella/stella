import { Result } from "better-result";

import { ACCOUNT_ACCESS, createSafeHandler } from "@/api/lib/api-handlers";
import { readMentionablePeople } from "@/api/lib/entities/comments/people";

const listTaskPeople = createSafeHandler(
  {
    effect: "unverified",
    contract: "patch",
    description:
      "List the people a task in this matter can go to and its comments can " +
      "name: everyone who can open the matter, each with user id, name, email and image, " +
      "ordered by name. An external collaborator gets only the matter's " +
      "assigned members.",
    permissions: { comment: ["create"] },
    accountAccess: ACCOUNT_ACCESS.sandbox,
    access: "read",
    mcp: {
      type: "capability",
      readClass: "tenant",
      reason: "workspace_schema",
      consumesServices: false,
    },
  },
  async function* ({ safeDb, session, user, workspaceId }) {
    const { people } = yield* Result.await(
      safeDb(
        async (tx) =>
          await readMentionablePeople(tx, {
            organizationId: session.activeOrganizationId,
            viewerId: user.id,
            workspaceId,
          }),
      ),
    );
    return Result.ok({ people });
  },
);

export default listTaskPeople;
