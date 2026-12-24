import { useState } from "react";
import type { CSSProperties } from "react";

import { panic } from "better-result";
import { useTranslations } from "use-intl";

import { Button } from "@stll/ui/button";
import { Checkbox } from "@stll/ui/checkbox";
import { DestructiveConfirm } from "@stll/ui/destructive-confirm-dialog";
import type { DestructiveConfirmOutcome } from "@stll/ui/destructive-confirm-dialog";
import { ReviewCommentActions } from "@stll/ui/review-comment-card";
import { TruncatedText } from "@stll/ui/truncated-text";
import { cn } from "@stll/ui/utils";

import { SelectionCommentNote } from "@/components/selection-comment";
import { useFormatter } from "@/i18n/formatting-context";
import { describeUserError } from "@/lib/errors/user-toast";

import type { MemberNameLookup } from "./skill-history.logic";
import { isOpenNote, type SkillNote } from "./skill-notes.logic";

const PANEL_TEXT_SCALE: CSSProperties & { "--reader-text-scale": number } = {
  "--reader-text-scale": 1,
};

const NOTE_TIME_FORMAT = {
  day: "numeric",
  hour: "2-digit",
  minute: "2-digit",
  month: "short",
} as const satisfies Intl.DateTimeFormatOptions;

type NoteListActions = {
  authorName: MemberNameLookup;
  canDelete: (note: SkillNote) => boolean;
  /** Without the comment permission a note can only be read. */
  canResolve: boolean;
  onDelete: (note: SkillNote) => Promise<DestructiveConfirmOutcome>;
  /** Goes to the passage, or to the proposal the note is on. */
  onOpen: (note: SkillNote) => void;
  onToggleResolved: (note: SkillNote) => void;
};

type SkillNoteListProps = {
  actions: NoteListActions;
  notes: readonly SkillNote[];
  /** Null while every open note goes into the next proposal. */
  picker: {
    canPick: (note: SkillNote) => boolean;
    isPicked: (note: SkillNote) => boolean;
    onPick: (note: SkillNote, picked: boolean) => void;
  } | null;
};

/** Every note on the skill, with the passage as it read when it was written. */
export const SkillNoteList = ({
  actions,
  notes,
  picker,
}: SkillNoteListProps) => (
  <ul className="divide-y" style={PANEL_TEXT_SCALE}>
    {notes.map((note) => (
      <li className="flex items-start gap-2 px-3 py-2" key={note.id}>
        {picker !== null && isOpenNote(note) && note.proposalId === null && (
          <Checkbox
            aria-label={note.body}
            checked={picker.isPicked(note)}
            className="mt-1.5"
            disabled={!picker.canPick(note)}
            onCheckedChange={(picked) => picker.onPick(note, picked)}
          />
        )}
        <div
          className={cn("min-w-0 flex-1", !isOpenNote(note) && "opacity-60")}
        >
          <NoteRow actions={actions} note={note} />
        </div>
      </li>
    ))}
  </ul>
);

type NoteRowProps = { actions: NoteListActions; note: SkillNote };

const NoteRow = ({
  actions: {
    authorName,
    canDelete,
    canResolve,
    onDelete,
    onOpen,
    onToggleResolved,
  },
  note,
}: NoteRowProps) => {
  const t = useTranslations();
  const format = useFormatter();
  const [deleting, setDeleting] = useState(false);
  return (
    <SelectionCommentNote
      author={{ name: authorName(note.authorId), image: null }}
      metadata={
        <time
          className="text-muted-foreground text-2xs"
          dateTime={note.createdAt}
        >
          {format.dateTime(new Date(note.createdAt), NOTE_TIME_FORMAT)}
        </time>
      }
      quote={<NotePassage note={note} onOpen={() => onOpen(note)} />}
      text={note.body}
    >
      {canResolve && (
        <ReviewCommentActions
          canDelete={canDelete(note)}
          deleteLabel={t("common.delete")}
          onDelete={() => setDeleting(true)}
          onToggleResolved={() => onToggleResolved(note)}
          reopenLabel={t("inspector.review.reopen")}
          resolveLabel={t("skillHistory.resolveNote")}
          resolved={!isOpenNote(note)}
        />
      )}
      <DestructiveConfirm
        cancelLabel={t("common.cancel")}
        confirmLabel={t("common.delete")}
        describeFailure={(error) =>
          describeUserError(error, t("skillHistory.noteDeleteFailed"))
        }
        description={t("common.cannotBeUndone")}
        onConfirm={async () => await onDelete(note)}
        onOpenChange={setDeleting}
        open={deleting}
        title={t("common.deleteNoteTitle")}
      />
    </SelectionCommentNote>
  );
};

const QUOTE_CLASS = "text-muted-foreground text-start text-xs italic";

type NotePassageProps = { note: SkillNote; onOpen: () => void };

/** The quoted passage, a way to it where it still stands as it was quoted. */
const NotePassage = ({
  note: { anchorText, place },
  onOpen,
}: NotePassageProps) => {
  const t = useTranslations();
  const quote = (
    <TruncatedText className={QUOTE_CLASS} lines={3}>
      <bdi>{anchorText}</bdi>
    </TruncatedText>
  );
  switch (place) {
    case "text":
      return (
        <Button className="block" onClick={onOpen} variant="plain">
          {/* Opening the note shows the passage whole. */}
          <TruncatedText
            className={cn(QUOTE_CLASS, "hover:underline")}
            hint={false}
            lines={3}
          >
            <bdi>{anchorText}</bdi>
          </TruncatedText>
        </Button>
      );
    case "changed":
      return (
        <>
          {quote}
          <p className="text-muted-foreground text-2xs">
            {t("skillHistory.noteTextChanged")}
          </p>
        </>
      );
    case "proposal":
      return (
        <>
          {quote}
          <Button onClick={onOpen} size="inline" variant="link">
            {t("common.openProposal")}
          </Button>
        </>
      );
    default:
      place satisfies never;
      return panic("Unhandled note place");
  }
};
