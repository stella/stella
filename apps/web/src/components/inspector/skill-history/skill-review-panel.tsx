import { useRef, useState } from "react";
import type { RefObject } from "react";

import { panic } from "better-result";
import { useTranslations } from "use-intl";

import { SKILL_PROPOSAL_COMMENTS_MAX } from "@stll/api-contract/agent-skills";
import { Button } from "@stll/ui/button";
import { useExternalSyncEffect } from "@stll/ui/effects";
import { Heading } from "@stll/ui/heading";
import { AiActionIcon, PencilLineIcon } from "@stll/ui/icons";
import { Popover, PopoverContent, PopoverTrigger } from "@stll/ui/popover";
import { ScrollArea } from "@stll/ui/scroll-area";
import {
  Sheet,
  SheetFooter,
  SheetHeader,
  SheetPanel,
  SheetPopup,
  SheetTitle,
} from "@stll/ui/sheet";
import { cn } from "@stll/ui/utils";

import { QueryViewFeedback } from "@/components/query-view-feedback";
import { useFormatter } from "@/i18n/formatting-context";
import { detached } from "@/lib/detached";

import { ProposalList } from "./proposal-panel";
import { SkillNoteList } from "./skill-note-list";
import { chooseNotes, type SkillNote } from "./skill-notes.logic";
import type { SkillBodyReview } from "./use-skill-body-review";

/** The part of the review the panel shows and acts on. */
type ShownReview = Pick<
  SkillBodyReview,
  | "authorName"
  | "canManage"
  | "canPropose"
  | "noteActions"
  | "notes"
  | "openCount"
  | "openNote"
  | "openProposal"
  | "openProposalId"
  | "groups"
  | "proposals"
  | "proposeFromNotes"
  | "suggestImprovements"
> & {
  actions: Pick<SkillBodyReview["actions"], "drafting">;
  views: Pick<SkillBodyReview["views"], "comments" | "proposals">;
};

/**
 * What is opened from the panel comes on screen once the panel is gone and has
 * handed the focus back, so that it finds the focus where it should return.
 */
const useLeavingFor = (open: boolean, close: () => void) => {
  const next = useRef<(() => void) | null>(null);
  // Opened again, by its button or by the page: what was chosen is dropped.
  useExternalSyncEffect(() => {
    if (open) {
      next.current = null;
    }
  }, [open]);
  return {
    leave: (then?: () => void) => {
      next.current = then ?? null;
      close();
    },
    onOpenChangeComplete: (isOpen: boolean) => {
      const then = next.current;
      next.current = null;
      if (!isOpen) {
        then?.();
      }
    },
  };
};

type SkillReviewMenuProps = {
  /** Too little room for the words: the count stays, a reader hears both. */
  compact: boolean;
  review: ShownReview;
  /** In the page header the actions menu opens reviews when none await a decision. */
  page?: {
    more: RefObject<HTMLButtonElement | null>;
    open: boolean;
    setOpen: (next: boolean) => void;
  };
};

/** Proposed changes and notes of a skill, counted while they are open. */
export const SkillReviewMenu = ({
  compact,
  review,
  page,
}: SkillReviewMenuProps) => {
  const t = useTranslations();
  const format = useFormatter();
  const [localOpen, setLocalOpen] = useState(false);
  const open = page?.open ?? localOpen;
  const setOpen = page?.setOpen ?? setLocalOpen;
  const { leave, onOpenChangeComplete } = useLeavingFor(open, () =>
    setOpen(false),
  );
  const inMenu = page !== undefined && review.openCount === 0;
  const trigger = (
    <Button
      size="sm"
      variant={review.openProposalId === null ? "ghost" : "outline"}
    >
      <PencilLineIcon className="size-3.5" />
      <span className={cn(compact && "sr-only")}>
        {t("skillHistory.proposals")}
      </span>
      {review.openCount > 0 && (
        <span className="bg-muted text-muted-foreground text-3xs ms-0.5 inline-flex min-w-4 items-center justify-center rounded-full px-1 font-medium tabular-nums">
          {format.number(review.openCount)}
        </span>
      )}
    </Button>
  );
  return (
    <Popover
      onOpenChange={setOpen}
      onOpenChangeComplete={onOpenChangeComplete}
      open={open}
    >
      {!inMenu && <PopoverTrigger render={trigger} />}
      <PopoverContent
        align="end"
        anchor={inMenu ? page.more : undefined}
        className="w-96"
        padding="none"
      >
        <SkillReviewPanel onLeave={leave} review={review} surface="popover" />
      </PopoverContent>
    </Popover>
  );
};

type SkillReviewSheetProps = {
  onOpenChange: (open: boolean) => void;
  open: boolean;
  review: ShownReview;
};

/** The same on a phone, which has no room for it beside the text. */
export const SkillReviewSheet = ({
  onOpenChange,
  open,
  review,
}: SkillReviewSheetProps) => {
  const t = useTranslations();
  const { leave, onOpenChangeComplete } = useLeavingFor(open, () =>
    onOpenChange(false),
  );
  return (
    <Sheet
      onOpenChange={onOpenChange}
      onOpenChangeComplete={onOpenChangeComplete}
      open={open}
    >
      <SheetPopup closeLabel={t("common.close")} side="block-end">
        <SheetHeader>
          <SheetTitle>{t("skillHistory.proposals")}</SheetTitle>
        </SheetHeader>
        <SkillReviewPanel onLeave={leave} review={review} surface="sheet" />
      </SheetPopup>
    </Sheet>
  );
};

type SkillReviewPanelProps = {
  /** Steps aside for something on the page, which `then` opens. */
  onLeave: (then?: () => void) => void;
  review: ShownReview;
  surface: "popover" | "sheet";
};

const SkillReviewPanel = ({
  onLeave,
  review,
  surface,
}: SkillReviewPanelProps) => {
  const t = useTranslations();
  const format = useFormatter();
  const { actions, notes, proposals } = review;
  const [picked, setPicked] = useState<ReadonlySet<string> | null>(null);
  const { candidates, chosen, isPicking } = chooseNotes(notes, picked);
  const chosenIds = new Set<string>(chosen.map(({ id }) => id));
  const pick = ({ id }: SkillNote, isPicked: boolean) => {
    const next = new Set(chosenIds);
    if (isPicked) {
      next.add(id);
    } else {
      next.delete(id);
    }
    setPicked(next);
  };
  const lists = (
    <>
      {proposals.length > 0 && (
        <ProposalList
          authorName={review.authorName}
          onOpenProposal={(proposalId) => {
            onLeave();
            review.openProposal(proposalId);
          }}
          openProposalId={review.openProposalId}
          groups={review.groups}
        />
      )}
      {review.views.proposals.type !== "items" ? (
        <div className="px-3 py-2">
          <QueryViewFeedback view={review.views.proposals} />
        </div>
      ) : (
        proposals.length === 0 &&
        notes.length === 0 && (
          <p className="text-muted-foreground px-3 py-2 text-sm">
            {t("skillHistory.noProposals")}
          </p>
        )
      )}
      {review.canManage &&
        (notes.length > 0 || review.views.comments.type !== "items") && (
          <section className={cn(proposals.length > 0 && "border-t")}>
            <Heading
              className="mx-3 mt-3"
              level={3}
              tone="muted"
              variant="note"
            >
              {t("common.notes")}
            </Heading>
            {review.views.comments.type === "items" ? null : (
              <div className="px-3 py-2">
                <QueryViewFeedback view={review.views.comments} />
              </div>
            )}
            {isPicking && review.canPropose && (
              <p className="text-muted-foreground px-3 pt-1 text-xs">
                {t("skillHistory.noteLimit", {
                  limit: format.number(SKILL_PROPOSAL_COMMENTS_MAX),
                  open: format.number(candidates.length),
                  selected: format.number(chosen.length),
                })}
              </p>
            )}
            <SkillNoteList
              actions={review.noteActions}
              notes={notes}
              onOpen={(note) => onLeave(() => review.openNote(note))}
              picker={
                isPicking && review.canPropose
                  ? {
                      canPick: ({ id }) =>
                        chosenIds.has(id) ||
                        chosen.length < SKILL_PROPOSAL_COMMENTS_MAX,
                      isPicked: ({ id }) => chosenIds.has(id),
                      onPick: pick,
                    }
                  : null
              }
            />
          </section>
        )}
    </>
  );
  const preparing = t("skillHistory.proposalBeingPrepared");
  const proposeAction = candidates.length > 0 && (
    <Button
      disabled={chosen.length === 0 || actions.drafting !== null}
      disabledReason={
        actions.drafting === null ? t("skillHistory.noNoteChosen") : preparing
      }
      loading={actions.drafting === "notes"}
      onClick={() =>
        detached(
          review.proposeFromNotes(chosen).then(() => onLeave()),
          "skill-history.propose-from-notes",
        )
      }
      size="sm"
      variant="outline"
    >
      {t("skillHistory.proposeFromNotes")}
    </Button>
  );
  const improveAction = (
    <Button
      disabled={actions.drafting !== null}
      disabledReason={preparing}
      loading={actions.drafting === "improvements"}
      onClick={() =>
        detached(
          review.suggestImprovements().then(() => onLeave()),
          "skill-history.suggest-improvements",
        )
      }
      size="sm"
      variant="ghost"
    >
      <AiActionIcon className="size-3.5" />
      {t("skillHistory.suggestImprovements")}
    </Button>
  );
  switch (surface) {
    case "popover":
      return (
        <>
          <ScrollArea className="max-h-96">{lists}</ScrollArea>
          {review.canPropose && (
            <div className="flex flex-wrap gap-2 border-t px-3 py-2">
              {proposeAction}
              {improveAction}
            </div>
          )}
        </>
      );
    case "sheet":
      return (
        <>
          <SheetPanel>
            {/* The rows keep their own space; the title's edge is theirs. */}
            <div className="-mx-3">{lists}</div>
          </SheetPanel>
          {review.canPropose && (
            <SheetFooter>
              {improveAction}
              {proposeAction}
            </SheetFooter>
          )}
        </>
      );
    default:
      surface satisfies never;
      return panic("Unhandled review surface");
  }
};
