import type { ChatAgentPermissionSubjectType } from "@stll/api-contract/chat-agent-permission-subject";

/** The most chats whose answers are kept; the one used longest ago goes first. */
export const CHAT_ANSWERS_MAX = 500;

/**
 * What members allowed an ACP agent for a chat ("Allow in this chat"), kept
 * by the chat's own folder on this computer (`HarnessTurnInput.cacheDir`),
 * for an agent whose process ends with each turn. No other chat has that
 * folder, a copy of the chat included, and it stays the chat's own when the
 * agent starts a new session in it. Only a member's own answer is written
 * here, never a stored permission or what a level allows.
 *
 * It lives in the sidecar's memory: it outlasts the desktop app's crash or
 * quick relaunch, as a kept harness process does, and ends when the member
 * quits, when the computer's account changes, when another version of the
 * app takes over, or when the sidecar ends itself idle. A chat whose entry
 * is gone is asked again.
 */
export class ChatAnswers {
  /** The least recently used first. */
  private readonly allowed = new Map<
    string,
    ReadonlySet<ChatAgentPermissionSubjectType>
  >();

  allow(chatDir: string, subject: ChatAgentPermissionSubjectType) {
    this.keep(chatDir, new Set([...this.of(chatDir), subject]));
    for (const oldest of this.allowed.keys()) {
      if (this.allowed.size <= CHAT_ANSWERS_MAX) {
        return;
      }
      this.allowed.delete(oldest);
    }
  }

  of(chatDir: string): ReadonlySet<ChatAgentPermissionSubjectType> {
    const kept = this.allowed.get(chatDir);
    if (kept === undefined) {
      return new Set();
    }
    this.keep(chatDir, kept);
    return kept;
  }

  drop(chatDir: string) {
    this.allowed.delete(chatDir);
  }

  private keep(
    chatDir: string,
    subjects: ReadonlySet<ChatAgentPermissionSubjectType>,
  ) {
    this.allowed.delete(chatDir);
    this.allowed.set(chatDir, subjects);
  }
}
