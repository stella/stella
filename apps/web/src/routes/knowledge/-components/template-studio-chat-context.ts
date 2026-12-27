import type { ChatRunTarget } from "@stll/api-contract/chat-run-target";

import { pinnedToCloud } from "@/components/chat/chat-send-gate";
import type {
  ChatSurfaceContext,
  ChatThreadOptionsContext,
} from "@/features/chat/chat-query-contract";
import { CHAT_EDIT_APPLY_MODE } from "@/lib/chat-edit-mode";

type TemplateStudioThreadContextOptions = Required<
  Pick<
    ChatThreadOptionsContext,
    "getActiveTemplate" | "getSendMode" | "getUserContext"
  >
>;

/**
 * What the studio reads its thread with.
 *
 * No `handleActiveDocxEditToolCall`: the transport never invokes it (the
 * approve path client-executes the tool), and `getActiveTemplate` already
 * keys the cache as "active-template".
 *
 * `getEditApplyMode` is pinned to "manual", never the user's composer-wide
 * edit-mode preference: Template Studio has no entity-backed active file for
 * the automatic `suggest_changes` apply to write a version against, and
 * `getChatTools` only keeps the client-executed queue variant (which the
 * surface's suggestion stepper depends on) registered when `editApplyMode !==
 * "auto"`. The surface renders no edit-mode selector, so this is the only
 * place that value is decided.
 */
export const templateStudioThreadContext = ({
  getActiveTemplate,
  getSendMode,
  getUserContext,
}: TemplateStudioThreadContextOptions) =>
  ({
    allowMissingThread: true,
    getUserContext,
    getSendMode,
    getActiveTemplate,
    getEditApplyMode: () => CHAT_EDIT_APPLY_MODE.manual,
  }) satisfies ChatThreadOptionsContext;

type TemplateStudioChatContextOptions = {
  threadContext: ReturnType<typeof templateStudioThreadContext>;
  /** Where the thread runs, as the page last read it. */
  getThreadRunTarget: () => ChatRunTarget | undefined;
};

/**
 * What the studio's chat gives its runtime. Its turns drive the template open
 * in the page, so they run on stella, also in a chat that runs on the member's
 * computer elsewhere.
 */
export const templateStudioChatContext = ({
  threadContext,
  getThreadRunTarget,
}: TemplateStudioChatContextOptions) =>
  ({
    ...threadContext,
    // The studio shows no matters, so its requests name none.
    getContextMatterIds: undefined,
    getRunTarget: () => pinnedToCloud(getThreadRunTarget()).runTarget,
  }) satisfies ChatSurfaceContext;
