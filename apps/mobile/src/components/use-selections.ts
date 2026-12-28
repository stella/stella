import { useState } from "react";

export type ThreadSelection = {
  readonly threadId: string;
  readonly matterId?: string | undefined;
  readonly title?: string | undefined;
  /** A conversation the phone opened under a new id, not yet sent. */
  readonly fresh?: boolean | undefined;
};

export type MatterSelection = {
  readonly workspaceId: string;
  readonly name: string;
};

export type TaskSelection = {
  readonly entityId: string;
  readonly workspaceId: string;
};

export type Selections = {
  readonly thread: ThreadSelection | null;
  readonly matter: MatterSelection | null;
  readonly task: TaskSelection | null;
};

export type SelectionChange = <K extends keyof Selections>(
  kind: K,
  value: Selections[K],
) => void;

const NOTHING: Selections = { matter: null, task: null, thread: null };

/**
 * What is selected on each tab. Another sign-in starts with nothing selected:
 * a selection carries names only its own account may read.
 */
export const useSelections = (signInId: string | undefined) => {
  const [selections, setSelections] = useState(NOTHING);
  const [selectedBy, setSelectedBy] = useState(signInId);
  if (selectedBy !== signInId) {
    setSelectedBy(signInId);
    setSelections(NOTHING);
  }
  const select: SelectionChange = (kind, value) => {
    setSelections((current) => ({ ...current, [kind]: value }));
  };
  return { select, selections };
};
