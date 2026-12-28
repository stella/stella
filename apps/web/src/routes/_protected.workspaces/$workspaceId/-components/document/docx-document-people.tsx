import { useSyncExternalStore } from "react";

import type { Awareness } from "y-protocols/awareness";

import { Tooltip, TooltipPopup, TooltipTrigger } from "@stll/ui/tooltip";

import { UserIdentityAvatar } from "@/components/user-avatar";

export type CollaborationPresenceUser = {
  id: string;
  image: string | null;
  name: string;
};

const readCollaborationPresenceUser = (
  value: unknown,
): CollaborationPresenceUser | null => {
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    return null;
  }
  if (!("user" in value)) {
    return null;
  }
  const user = value.user;
  if (user === null || typeof user !== "object" || Array.isArray(user)) {
    return null;
  }
  if (!("id" in user) || !("image" in user) || !("name" in user)) {
    return null;
  }
  const { id, image, name } = user;
  if (
    typeof id !== "string" ||
    typeof name !== "string" ||
    (image !== null && typeof image !== "string")
  ) {
    return null;
  }
  return { id, image, name };
};

const readCollaborationPresence = (awareness: Awareness) => {
  const users = new Map<string, CollaborationPresenceUser>();
  for (const state of awareness.getStates().values()) {
    const user = readCollaborationPresenceUser(state);
    if (user !== null) {
      users.set(user.id, user);
    }
  }
  return [...users.values()];
};

const hasSameCollaborationPresence = (
  previous: CollaborationPresenceUser[],
  next: CollaborationPresenceUser[],
) =>
  previous.length === next.length &&
  previous.every((user, index) => {
    const nextUser = next.at(index);
    return (
      nextUser !== undefined &&
      user.id === nextUser.id &&
      user.image === nextUser.image &&
      user.name === nextUser.name
    );
  });

// The last presence list read per awareness: a snapshot that keeps its
// identity until someone joins, leaves or changes their name or picture.
const presenceSnapshots = new WeakMap<Awareness, CollaborationPresenceUser[]>();

const readPresenceSnapshot = (awareness: Awareness) => {
  const previous = presenceSnapshots.get(awareness);
  const next = readCollaborationPresence(awareness);
  if (previous !== undefined && hasSameCollaborationPresence(previous, next)) {
    return previous;
  }
  presenceSnapshots.set(awareness, next);
  return next;
};

/** Everyone in the document, the reader included. */
export const useDocxDocumentPeople = (awareness: Awareness) => {
  // The awareness is the store: its `change` event notifies, and the list is
  // read from it in the render that shows it.
  const subscribe = (onChange: () => void) => {
    awareness.on("change", onChange);
    return () => {
      awareness.off("change", onChange);
    };
  };
  const readPresence = () => readPresenceSnapshot(awareness);
  return useSyncExternalStore(subscribe, readPresence, readPresence);
};

/** The people in the document who are not the reader. */
export const otherDocxDocumentPeople = (
  people: readonly CollaborationPresenceUser[],
  awareness: Awareness,
) => {
  const own = readCollaborationPresenceUser(awareness.getLocalState());
  return people.filter((person) => person.id !== own?.id);
};

export const DocxDocumentPeople = ({
  people,
}: {
  people: readonly CollaborationPresenceUser[];
}) => {
  // Its padding alone would take room from the file name.
  if (people.length === 0) {
    return null;
  }
  return (
    <ul className="overlap-stack shrink-0 px-2">
      {people.map((person) => (
        <Tooltip key={person.id}>
          <TooltipTrigger
            render={<li aria-label={person.name} className="rounded-full" />}
          >
            <UserIdentityAvatar
              className="text-3xs size-7"
              image={person.image}
              name={person.name}
            />
          </TooltipTrigger>
          <TooltipPopup>{person.name}</TooltipPopup>
        </Tooltip>
      ))}
    </ul>
  );
};
