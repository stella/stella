import * as v from "valibot";

import { chatAgentPermissionSubjectSchema } from "./chat-agent-permission-subject";
import { CHAT_LOCAL_RUN_HARNESSES } from "./chat-run-target";

/** The complete permission a card can store, named by the turn that asked. */
export const chatStandingPermissionSchema = v.strictObject({
  harness: v.picklist(CHAT_LOCAL_RUN_HARNESSES),
  subject: chatAgentPermissionSubjectSchema,
});
export type ChatStandingPermission = v.InferOutput<
  typeof chatStandingPermissionSchema
>;
