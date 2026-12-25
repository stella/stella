import { CHAT_PINNED_TO_CLOUD } from "@/components/chat/chat-send-gate";
import type { ChatSurfaceContext } from "@/features/chat/chat-query-contract";
import { CHAT_EDIT_APPLY_MODE } from "@/lib/chat-edit-mode";

/** Where the studio's turns run, for its send gate and for every request: they
 *  drive the template open in the page, also in a chat that runs on the
 *  member's computer elsewhere. */
export const TEMPLATE_STUDIO_TURNS = CHAT_PINNED_TO_CLOUD;

type TemplateStudioChatContextOptions = Required<
  Pick<
    ChatSurfaceContext,
    "getActiveTemplate" | "getSendMode" | "getUserContext"
  >
>;

/**
 * What the studio's chat gives its runtime.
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
export const templateStudioChatContext = ({
  getActiveTemplate,
  getSendMode,
  getUserContext,
}: TemplateStudioChatContextOptions) =>
  ({
    allowMissingThread: true,
    getUserContext,
    getSendMode,
    getActiveTemplate,
    getEditApplyMode: () => CHAT_EDIT_APPLY_MODE.manual,
    getRunTarget: () => TEMPLATE_STUDIO_TURNS.runTarget,
  }) satisfies ChatSurfaceContext;
