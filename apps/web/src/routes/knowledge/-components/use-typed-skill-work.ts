import { useState } from "react";

import { useTranslations } from "use-intl";

import type { SkillText } from "@/components/inspector/skill-history/use-skill-text";
import type { SkillTypedWork } from "@/components/skill-publishing/use-skill-publishing";

import {
  holdsSkillText,
  isSavableSkillText,
  isSkillTextUnsaved,
  SKILL_TEXT_FIELDS,
  skillTextWrite,
} from "./skill-metadata-draft.logic";
import type {
  SkillMetadataSnapshot,
  SkillTextBases,
  SkillTextField,
  SkillTextWrite,
  SkillTextWrites,
} from "./skill-metadata-draft.logic";

type TypedSkillWorkOptions = {
  bases: SkillTextBases;
  /** What the fields show. */
  draft: Record<SkillTextField, string>;
  dropAllText: () => void;
  /** The field a colleague's change holds back; the page says so itself. */
  heldBack: SkillTextField | null;
  /** Another page is opening over this one. */
  isLeaving?: boolean | undefined;
  /** A setting beside the text fields is being saved. */
  isSwitching: boolean;
  /** Whether the write went through; a failure is told already. */
  save: (write: SkillTextWrite) => Promise<boolean>;
  setCommandError: (error: string | null) => void;
  stored: SkillMetadataSnapshot | undefined;
  text: SkillText;
  writes: SkillTextWrites;
};

export type SkillPageWork = SkillTypedWork & {
  /** Details whose last save failed, and still wait. */
  failedFields: readonly SkillTextField[];
  isDirty: boolean;
  /** A save is running or about to; a failed one is not. */
  isSaving: boolean;
  /** Settle because the page is being left; the details wait meanwhile. */
  settleToLeave: () => Promise<boolean>;
};

type HoldWhileOptions = {
  hold: (step: 1 | -1) => void;
  run: () => Promise<boolean>;
};

/** Lets go however the run ends. */
const holdWhile = async ({ hold, run }: HoldWhileOptions) => {
  hold(1);
  try {
    return await run();
  } finally {
    hold(-1);
  }
};

/**
 * Everything typed on the skill's page, its details as well as its files, as
 * one: leaving, publishing and discarding ask here, so none of them passes
 * over a field.
 */
export const useTypedSkillWork = ({
  bases,
  draft,
  dropAllText,
  heldBack,
  isLeaving = false,
  isSwitching,
  save,
  setCommandError,
  stored,
  text: { owner, unsaved },
  writes,
}: TypedSkillWorkOptions) => {
  const t = useTranslations();
  const [failedFields, setFailedFields] = useState<ReadonlySet<SkillTextField>>(
    () => new Set(),
  );
  const [settling, setSettling] = useState(0);
  const [leaving, setLeaving] = useState(0);
  // Read across awaits, where the values of a render are too old.
  const [edits] = useState(() => new Map<SkillTextField, { raw: string }>());
  const [savedEdits] = useState(
    () => new Map<SkillTextField, { raw: string }>(),
  );
  const [sending] = useState(
    () =>
      new Map<
        SkillTextField,
        { saved: Promise<boolean>; value: SkillTextWrite["value"] }
      >(),
  );

  const shownWrite = (field: SkillTextField) =>
    skillTextWrite(field, { base: bases[field], raw: draft[field] });
  const settled = (field: SkillTextField, saved: boolean) => {
    setFailedFields((current) => {
      if (current.has(field) === !saved) {
        return current;
      }
      const next = new Set(current);
      if (saved) {
        next.delete(field);
      } else {
        next.add(field);
      }
      return next;
    });
    return saved;
  };
  const send = async (write: SkillTextWrite) => {
    const { field, value } = write;
    const running = sending.get(field);
    if (running?.value === value) {
      return await running.saved;
    }
    const turn = { saved: save(write), value };
    sending.set(field, turn);
    const saved = await turn.saved;
    if (sending.get(field) === turn) {
      sending.delete(field);
    }
    return saved;
  };
  /** Save a field as it stands. */
  const saveField = async (
    write: SkillTextWrite,
    justSaved?: SkillTextWrite,
  ): Promise<boolean> => {
    const { field } = write;
    const edit = edits.get(field);
    // The answer to a save arrives before the page shows it.
    const isSaved =
      justSaved === undefined
        ? edit !== undefined &&
          savedEdits.get(field) === edit &&
          edit.raw === write.raw
        : justSaved.value === write.value;
    const isHeld =
      justSaved === undefined &&
      !sending.has(field) &&
      stored !== undefined &&
      holdsSkillText(write, { stored, writes });
    if (isSaved || isHeld) {
      return settled(field, true);
    }
    if (!isSavableSkillText(write)) {
      if (field === "command") {
        setCommandError(t("knowledge.skills.errors.commandInvalid"));
      }
      return settled(field, false);
    }
    if (!(await send(write))) {
      return settled(field, false);
    }
    if (edit !== undefined) {
      savedEdits.set(field, edit);
    }
    return settled(field, true);
  };
  /** Save a field, and what is typed into it while that runs. */
  const settleField = async (
    write: SkillTextWrite,
    justSaved?: SkillTextWrite,
  ): Promise<boolean> => {
    const { field } = write;
    const edit = edits.get(field);
    if (!(await saveField(write, justSaved))) {
      return false;
    }
    const later = edits.get(field);
    return (
      later === undefined ||
      later === edit ||
      (await settleField(
        skillTextWrite(field, { base: bases[field], raw: later.raw }),
        write,
      ))
    );
  };

  const unsavedFields =
    stored === undefined
      ? []
      : SKILL_TEXT_FIELDS.filter((field) =>
          isSkillTextUnsaved(shownWrite(field), { stored, writes }),
        );
  const texts = [...unsaved];
  const settle = async () => {
    setSettling((count) => count + 1);
    const saved = await Promise.all([
      owner.settle(),
      ...unsavedFields.map(
        async (field) => await settleField(shownWrite(field)),
      ),
    ]);
    setSettling((count) => count - 1);
    return !saved.includes(false);
  };
  const work: SkillPageWork = {
    discard: () => {
      owner.discard();
      edits.clear();
      dropAllText();
      setFailedFields(new Set());
    },
    failedFields: unsavedFields.filter(
      (field) => failedFields.has(field) && field !== heldBack,
    ),
    isDirty: unsavedFields.length > 0 || texts.length > 0,
    isSaving:
      isSwitching ||
      settling > 0 ||
      texts.some(([, { failure }]) => failure === null) ||
      SKILL_TEXT_FIELDS.some(
        (field) => writes[field]?.status.type === "pending",
      ),
    settle,
    settleToLeave: async () =>
      await holdWhile({
        hold: (step) => setLeaving((count) => count + step),
        run: settle,
      }),
  };
  return {
    /** What is typed once the page is being left would go with it. */
    areDetailsReadOnly: isLeaving || leaving > 0,
    /** The person left the field; what they type next waits for its own turn. */
    commitField: async (field: SkillTextField) => {
      const write = shownWrite(field);
      // Nothing typed, and nothing there to suggest.
      if (write.base !== undefined || isSavableSkillText(write)) {
        await saveField(write);
      }
    },
    forgetEdit: (field: SkillTextField) => {
      edits.delete(field);
    },
    noteEdit: (field: SkillTextField, raw: string) => {
      edits.set(field, { raw });
    },
    work,
  };
};
