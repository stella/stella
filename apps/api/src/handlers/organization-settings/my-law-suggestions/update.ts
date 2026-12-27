import { Result } from "better-result";
import * as v from "valibot";

import {
  lawComputerAgreed,
  lawComputerEnded,
} from "@/api/lib/agent-skills/law-member-computer-effects";
import {
  agreeToLawSuggestions,
  declineLawSuggestions,
} from "@/api/lib/agent-skills/law-member-computers";
import { ACCOUNT_ACCESS, createSafeRootHandler } from "@/api/lib/api-handlers";
import type { HandlerConfig } from "@/api/lib/api-handlers";
import { noResourceSetUpdates } from "@/api/lib/resource-set-realtime";

import { lawSuggestionAnswerChanged } from "./changed";

const MAX_REVISION_LENGTH = 64;

const config = {
  effect: "write",
  contract: "patch",
  description:
    "Agree that your own computer writes this organization's suggested " +
    "wording for skills when a provision they cite changes, or decline. " +
    "Agreeing names the `revision` last read (null before the first answer) " +
    "and is refused with version_conflict once the answer changed. " +
    "Declining always applies and ends a suggestion your computer writes " +
    "now. Changes are audited.",
  // permissions-exempt: the write reaches nothing but the caller's own answer
  // (user + organization RLS), so workspace:read is the grant.
  permissions: { workspace: ["read"] },
  accountAccess: ACCOUNT_ACCESS.standard,
  aggregateMutation: {
    type: "independent",
    reason:
      "The caller's one row: agreeing lands only on the revision it names, and declining on whatever is stored.",
  },
  realtime: noResourceSetUpdates(
    "Only the caller reads their answer; a user event tells their other clients",
  ),
  access: "write",
  // An agent must not agree for a person, or start work on their computer.
  mcp: { type: "internal", reason: "agent_autonomy_ceiling" },
  body: v.variant("answer", [
    v.strictObject({
      answer: v.literal("agreed"),
      revision: v.nullable(
        v.pipe(v.string(), v.maxLength(MAX_REVISION_LENGTH)),
      ),
    }),
    v.strictObject({ answer: v.literal("declined") }),
  ]),
} satisfies HandlerConfig;

const updateMyLawSuggestions = createSafeRootHandler(
  config,
  async function* ({ body, recordAuditEvent, safeDb, session, user }) {
    const member = {
      organizationId: session.activeOrganizationId,
      userId: user.id,
    };
    const change = { member, now: new Date(), recordAuditEvent };
    if (body.answer === "declined") {
      const ended = yield* Result.await(
        safeDb(async (tx) => await declineLawSuggestions(tx, change)),
      );
      if (ended === null) {
        return Result.err(lawSuggestionAnswerChanged());
      }
      lawComputerEnded(member, ended);
      return Result.ok(ended.state);
    }
    const { revision } = body;
    const state = yield* Result.await(
      safeDb(
        async (tx) => await agreeToLawSuggestions(tx, { ...change, revision }),
      ),
    );
    if (state === null) {
      return Result.err(lawSuggestionAnswerChanged());
    }
    lawComputerAgreed(member);
    return Result.ok(state);
  },
);

export default updateMyLawSuggestions;
