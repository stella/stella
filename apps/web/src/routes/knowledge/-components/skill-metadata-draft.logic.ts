import { slugify } from "@stll/text-normalize";
import { Temporal } from "@stll/time";

// A skill is invoked in chat via /its-command; suggest the skill's name as that
// command by default (lowercase, hyphenated) so the field reads as /skill-name.
// slugify transliterates, so "Česká dovednost" suggests "ceska-dovednost"
// rather than dropping the accented letters. 49 characters is the API's
// command limit.
const COMMAND_MAX_LENGTH = 49;

const slugifyCommand = (name: string): string =>
  slugify(name, {
    charset: "ascii",
    fallback: "",
    maxLength: COMMAND_MAX_LENGTH,
    separator: "-",
  });

/** Whether the assistant may pick the skill by itself or waits to be asked. */
export type SkillInvocation = "auto" | "manual";

export type SkillMetadataSnapshot = {
  command: string | null;
  description: string;
  enabled: boolean;
  id: string;
  updatedAt: string;
  invocation: SkillInvocation;
  name: string;
};

/** The skill editor's editable header fields. */
export type SkillMetadataDraft = {
  command: string;
  description: string;
  enabled: boolean;
  invocation: SkillInvocation;
  name: string;
};

/** The draft a server snapshot shows before the user edits anything. */
export const skillMetadataDraft = (
  snapshot: SkillMetadataSnapshot,
): SkillMetadataDraft => ({
  command: snapshot.command ?? slugifyCommand(snapshot.name),
  description: snapshot.description,
  enabled: snapshot.enabled,
  invocation: snapshot.invocation,
  name: snapshot.name,
});

export type SkillTextWrite = { raw: string } & (
  | { field: "name" | "description"; value: string }
  | { field: "command"; value: string | null }
);

type TextField = SkillTextWrite["field"];
type TextWriteStatus =
  | { type: "pending" }
  | { type: "failed"; outcome: "refused" | "uncertain" }
  | { type: "reconciled"; updatedAt: string }
  | { type: "saved"; updatedAt: string };

export type SkillTextWrites = Partial<
  Record<
    TextField,
    {
      write: SkillTextWrite;
      status: TextWriteStatus;
    }
  >
>;

// A second blur may queue a different target before the first response.
// Only the latest request for this field can release its draft.
export const settleSkillTextWrite = (
  writes: SkillTextWrites,
  write: SkillTextWrite,
  status: TextWriteStatus,
): SkillTextWrites =>
  writes[write.field]?.write === write
    ? { ...writes, [write.field]: { write, status } }
    : writes;

const observed = (status: TextWriteStatus, snapshot: SkillMetadataSnapshot) =>
  status.type === "saved" &&
  Temporal.Instant.compare(snapshot.updatedAt, status.updatedAt) >= 0;

export const outstandingSkillTextWrites = (
  writes: SkillTextWrites,
  snapshot: SkillMetadataSnapshot,
): SkillTextWrites => {
  const entries = Object.entries(writes);
  const outstanding = entries.filter(
    ([, { status }]) =>
      !observed(status, snapshot) &&
      !(
        status.type === "reconciled" &&
        Temporal.Instant.compare(snapshot.updatedAt, status.updatedAt) >= 0
      ),
  );
  return outstanding.length === entries.length
    ? writes
    : Object.fromEntries(outstanding);
};

type RebaseSkillMetadataDraftOptions = {
  writes?: SkillTextWrites;
  draft: SkillMetadataDraft;
  next: SkillMetadataSnapshot;
  previous: SkillMetadataSnapshot;
};

/**
 * The draft once a new server snapshot arrives. A field the user left as the
 * previous snapshot showed it follows the new snapshot; a field the user has
 * changed keeps their value, so saving one field (which refetches the skill)
 * never discards unsaved text in another. A snapshot of another skill (the
 * editor navigated) replaces the draft.
 */
export const rebaseSkillMetadataDraft = ({
  draft,
  next,
  previous,
  writes,
}: RebaseSkillMetadataDraftOptions): SkillMetadataDraft => {
  if (next.id !== previous.id) {
    return skillMetadataDraft(next);
  }
  const shown = skillMetadataDraft(previous);
  const incoming = skillMetadataDraft(next);
  const text = (field: TextField) => {
    const entry = writes?.[field];
    if (!entry) {
      return draft[field] === shown[field] ? incoming[field] : draft[field];
    }
    // Returning to the previous snapshot is itself a newer edit. Compare
    // with the submitted input only once its own write has been observed.
    if (!observed(entry.status, next) || draft[field] !== entry.write.raw) {
      return draft[field];
    }
    return field === "command" &&
      next.command === null &&
      entry.write.value === null
      ? ""
      : incoming[field];
  };
  return {
    command: text("command"),
    description: text("description"),
    enabled: draft.enabled === shown.enabled ? incoming.enabled : draft.enabled,
    invocation:
      draft.invocation === shown.invocation
        ? incoming.invocation
        : draft.invocation,
    name: text("name"),
  };
};
