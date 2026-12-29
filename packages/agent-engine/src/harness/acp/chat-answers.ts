import type { ChatAgentPermissionSubjectType } from "@stll/api-contract/chat-agent-permission-subject";

/** The most chats whose answers are kept; the one used longest ago goes first. */
export const CHAT_ANSWERS_MAX = 500;

/** One chat's session of the agent. */
export type AnsweredSession = {
  sessionId: string;
  /** The chat's own folder on this computer, which no other chat has. */
  cacheDir: string;
};

/**
 * What members allowed an ACP agent for a chat ("Allow in this chat"), kept
 * by the agent session the chat's next turn resumes, for an agent whose
 * process ends with each turn. Only a member's own answer is written here,
 * never a stored permission or what a level allows.
 *
 * It lives in the sidecar's memory: it outlasts the desktop app's crash or
 * quick relaunch, as a kept harness process does, and ends when the member
 * quits, when another version of the app takes over, or when the sidecar
 * ends itself idle. A chat whose entry is gone is asked again.
 */
export class ChatAnswers {
  /** The least recently used first. */
  private readonly allowed = new Map<
    string,
    ReadonlySet<ChatAgentPermissionSubjectType>
  >();

  allow(session: AnsweredSession, subject: ChatAgentPermissionSubjectType) {
    this.keep(keyOf(session), new Set([...this.of(session), subject]));
    for (const oldest of this.allowed.keys()) {
      if (this.allowed.size <= CHAT_ANSWERS_MAX) {
        return;
      }
      this.allowed.delete(oldest);
    }
  }

  of(session: AnsweredSession): ReadonlySet<ChatAgentPermissionSubjectType> {
    const key = keyOf(session);
    const kept = this.allowed.get(key);
    if (kept === undefined) {
      return new Set();
    }
    this.keep(key, kept);
    return kept;
  }

  drop(session: AnsweredSession) {
    this.allowed.delete(keyOf(session));
  }

  private keep(
    key: string,
    subjects: ReadonlySet<ChatAgentPermissionSubjectType>,
  ) {
    this.allowed.delete(key);
    this.allowed.set(key, subjects);
  }
}

const keyOf = ({ cacheDir, sessionId }: AnsweredSession) =>
  JSON.stringify([cacheDir, sessionId]);
