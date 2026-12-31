import type { ChatUIMessage } from "@/components/chat/chat-ui-tools-types";

type AskedMessage = Pick<ChatUIMessage, "id" | "metadata" | "role">;

export type AskedVersion = NonNullable<
  NonNullable<AskedMessage["metadata"]>["askedOnVersion"]
>;

/**
 * The version a question's answer went by, as far as it is certain. The
 * current one always was. An answer to a question on an earlier version names
 * the version once it has read it; until then, and where a run never got the
 * file, nothing is known.
 */
const versionGoneBy = (
  messages: readonly AskedMessage[],
  index: number,
): AskedVersion | undefined => {
  const asked = messages.at(index)?.metadata?.askedOnVersion;
  if (asked?.shownAs !== "earlier") {
    return asked?.shownAs === "current" ? asked : undefined;
  }
  for (const { metadata, role } of messages.slice(index + 1)) {
    if (role === "user") {
      return undefined;
    }
    if (metadata?.answeredFromVersion === asked.versionNumber) {
      return asked;
    }
  }
  return undefined;
};

/**
 * The questions a version of the document begins at, by message id. Empty
 * while a chat stays with one version; once it goes on with another, its
 * first part has a line as well.
 */
export const versionStarts = (
  messages: readonly AskedMessage[],
): ReadonlyMap<string, AskedVersion> => {
  const starts = new Map<string, AskedVersion>();
  let first: { id: string; version: AskedVersion } | undefined;
  let last: AskedVersion | undefined;
  for (const [index, { id }] of messages.entries()) {
    const version = versionGoneBy(messages, index);
    if (version === undefined) {
      continue;
    }
    if (last?.entityId !== version.entityId) {
      first = { id, version };
    } else if (last.versionId !== version.versionId) {
      if (first !== undefined) {
        starts.set(first.id, first.version);
        first = undefined;
      }
      starts.set(id, version);
    }
    last = version;
  }
  return starts;
};
