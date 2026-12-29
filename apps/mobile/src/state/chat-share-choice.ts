import type { ChatThreadParticipantRole } from "@stll/api-contract/chat-thread-shares";

import type {
  ChatThreadShareChange,
  ChatThreadShares,
} from "./chat-thread-shares";

type Person = {
  readonly userId: string;
  readonly name: string;
  readonly email: string;
};
type Role = ChatThreadParticipantRole;
export type ShareChoice =
  | { type: "person"; person: Person; role: Role; showEmail?: boolean }
  | { type: "add"; person: Person; role: Role; showEmail?: boolean }
  | { type: "matter"; role: Role | null }
  | { type: "confirm"; role: Role };

type ChoiceResult =
  { next: ShareChoice } | { change: ChatThreadShareChange } | { close: true };

/** A role tap never grants access to the matter or invites a new reader. */
export const chooseRole = (
  choice: Exclude<ShareChoice, { type: "confirm" }>,
  role: Role,
): ChoiceResult => {
  if (choice.type === "add") {
    return { next: { ...choice, role } };
  }
  if (role === choice.role) {
    return { close: true };
  }
  if (choice.type === "matter") {
    return { next: { type: "confirm", role } };
  }
  return {
    change: { type: "changeMemberRole", userId: choice.person.userId, role },
  };
};

export const confirmShare = (
  choice: Extract<ShareChoice, { type: "add" | "confirm" }>,
): ChatThreadShareChange =>
  choice.type === "confirm"
    ? { type: "shareWithMatter", role: choice.role }
    : { type: "addMember", userId: choice.person.userId, role: choice.role };

export type ShareAudience = NonNullable<ChatThreadShares["requiredMatters"]>;

export const multipleMatters = (audience: ShareAudience) =>
  audience.visible.length + audience.unavailableCount > 1;

/** Only successful reads reach this choice. Older servers omit the list. */
export const confirmationMessage = (
  role: Role,
  audience: ShareAudience | undefined,
) => {
  if (!audience || audience.visible.length === 0) {
    return role === "cowork" ? "confirmAllMattersCowork" : "confirmAllMatters";
  }
  if (multipleMatters(audience)) {
    return role === "cowork" ? "confirmMattersCowork" : "confirmMatters";
  }
  return role === "cowork" ? "confirmMatterCowork" : "confirmMatter";
};

export const audienceChanged = (
  before: ShareAudience,
  after: ShareAudience | undefined,
) =>
  after !== undefined &&
  (before.unavailableCount !== after.unavailableCount ||
    before.visible.length !== after.visible.length ||
    before.visible.some(
      ({ id, name }) =>
        !after.visible.some((item) => item.id === id && item.name === name),
    ));

export const sameName = (people: readonly Person[], person: Person) =>
  people.some(
    (other) =>
      other.userId !== person.userId &&
      other.name.trim().toLowerCase() === person.name.trim().toLowerCase(),
  );
