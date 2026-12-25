import { useState } from "react";
import type { CSSProperties, ReactNode } from "react";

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

export type SkillNoteActions = {
  authorName: MemberNameLookup;
  canDelete: (note: SkillNote) => boolean;
  /** Without the comment permission a note can only be read. */
  canResolve: boolean;
  onDelete: (note: SkillNote) => Promise<DestructiveConfirmOutcome>;
  onToggleResolved: (note: SkillNote) => void;
};

type SkillNoteListProps = {
  actions: SkillNoteActions;
  notes: readonly SkillNote[];
  /** Goes to the passage, or to the proposal the note is on. */
  onOpen: (note: SkillNote) => void;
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
  onOpen,
  picker,
}: SkillNoteListProps) => (
  <ul className="divide-y">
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
          <SkillNoteCard
            actions={actions}
            note={note}
            quote={<NotePassage note={note} onOpen={() => onOpen(note)} />}
          />
        </div>
      </li>
    ))}
  </ul>
);

type SkillNoteCardProps = {
  actions: SkillNoteActions;
  note: SkillNote;
  /** Left out beside the passage itself. */
  quote?: ReactNode;
};

/** A note with its author, time and what may be done with it. */
export const SkillNoteCard = ({
  actions: { authorName, canDelete, canResolve, onDelete, onToggleResolved },
  note,
  quote,
}: SkillNoteCardProps) => {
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
      quote={quote}
      style={PANEL_TEXT_SCALE}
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
