/**
 * The contract check before it runs: the points themselves, ready to check.
 *
 * The list a reviewer reads here is the list the answers land in, so starting
 * a check changes the rows and never the page.
 */

import { createContext, use, useRef, useState } from "react";
import type { ReactNode } from "react";

import { useQuery, useQueryClient } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { useTranslations } from "use-intl";

import { DOCUMENT_REVIEW_LIMITS } from "@stll/api-contract";
import { DOCX_MIME_TYPE } from "@stll/api-contract/mime-types";
import { BidiText } from "@stll/ui/bidi-text";
import { Button } from "@stll/ui/button";
import { DirectionalIcon } from "@stll/ui/directional-icon";
import { useLayoutSyncEffect, useMountLayoutEffect } from "@stll/ui/effects";
import { Heading } from "@stll/ui/heading";
import {
  ArrowLeftIcon,
  ChevronDownIcon,
  ClipboardCheckIcon,
  FileTextIcon,
  PlusIcon,
  XIcon,
} from "@stll/ui/icons";
import { Input } from "@stll/ui/input";
import {
  List,
  ListGroup,
  ListGroupHeader,
  ListGroupTitle,
  ListItem,
  ListItemActions,
  ListItemContent,
  ListItemDescription,
  ListItemMedia,
  ListItemTitle,
} from "@stll/ui/list";
import { ListItemSkeleton } from "@stll/ui/list-shell";
import {
  Menu,
  MenuItem,
  MenuPopup,
  MenuRadioGroup,
  MenuRadioItem,
  MenuSeparator,
  MenuTrigger,
} from "@stll/ui/menu";
import { ScrollArea } from "@stll/ui/scroll-area";
import { Skeleton } from "@stll/ui/skeleton";
import { TruncatedText } from "@stll/ui/truncated-text";
import { cn } from "@stll/ui/utils";

import {
  customPerspectiveInput,
  emptyReviewSetup,
  isSamePerspective,
  NEUTRAL_PERSPECTIVE,
  REVIEW_START_MODE,
} from "@/components/ai-suggestions/document-review-basis.logic";
import type {
  ReferenceFile,
  ReviewParty,
  ReviewPerspective,
  ReviewSetup,
  ReviewStartMode,
} from "@/components/ai-suggestions/document-review-basis.logic";
import { documentReviewPartiesDetectOptions } from "@/components/ai-suggestions/document-review-queries";
import { SeverityChip } from "@/components/ai-suggestions/review-position-row";
import { DocumentIcon } from "@/components/document-icon";
import {
  clientPerspective,
  pointStandard,
  proposedPlaybookId,
} from "@/components/inspector/review-start.logic";
import { QueryViewFeedback } from "@/components/query-view-feedback";
import type { QueryViewFeedbackProps } from "@/components/query-view-feedback";
import { SearchDialog } from "@/components/search-dialog";
import { useAuthenticatedUser } from "@/lib/authenticated-user-context";
import { TOOLBAR_ROW_HEIGHT } from "@/lib/consts";
import { notifyUserProblem } from "@/lib/errors/user-toast";
import type {
  PlaybookListItem,
  Position,
  PositionSeverity,
} from "@/lib/knowledge/playbook-types";
import {
  playbookDetailOptions,
  recentPlaybooksOptions,
} from "@/lib/knowledge/queries";
import { queryView } from "@/lib/query-view.logic";
import { useQueryViewError } from "@/lib/use-query-view";
import { workspaceOptions } from "@/lib/workspaces/queries";

/** Level one of the check, in the same place before, during and after it: the
 *  fact, then whom the check is for and what it measures against on one line. */
export const ReviewHead = ({
  title,
  basis,
}: {
  title: string;
  basis?: ReactNode;
}) => (
  <div className="space-y-1 px-1 pt-1 pb-4">
    <Heading level={2} tabIndex={-1} variant="title">
      {title}
    </Heading>
    {basis}
  </div>
);

/** Whether the step that left held the focus, until the next one takes it. */
const createFocusHandover = () => {
  let pending = false;
  return {
    leave: (heldFocus: boolean) => {
      pending = heldFocus;
    },
    take: () => {
      const taken = pending;
      pending = false;
      return taken;
    },
  };
};

const FocusHandoverContext = createContext<ReturnType<
  typeof createFocusHandover
> | null>(null);

/** The steps of one check: the focus passes from the step that leaves to the
 *  title of the one that comes, so the keyboard keeps its place. */
export const ReviewSteps = ({ children }: { children: ReactNode }) => {
  const [handover] = useState(createFocusHandover);
  return (
    <FocusHandoverContext value={handover}>{children}</FocusHandoverContext>
  );
};

/** Puts a focus whose control has gone on the step's title. A reader who has
 *  moved it elsewhere keeps it there. */
const focusTitleIfLost = (step: HTMLElement) => {
  const { activeElement, body } = document;
  if (activeElement === null || activeElement === body) {
    step
      .querySelector<HTMLElement>("h2[tabindex]")
      ?.focus({ preventScroll: true });
  }
};

/** Hands the focus on when this step leaves, and takes it when it comes. */
const ReviewStep = ({
  children,
  contentKey,
}: {
  children: ReactNode;
  contentKey?: string | undefined;
}) => {
  const handover = use(FocusHandoverContext);
  const stepRef = useRef<HTMLDivElement>(null);
  useMountLayoutEffect(() => {
    const step = stepRef.current;
    if (step === null || handover === null) {
      return undefined;
    }
    if (handover.take()) {
      focusTitleIfLost(step);
    }
    return () => {
      const { activeElement } = document;
      // A step can also be left from its open menu, which stands outside it.
      handover.leave(
        activeElement !== null &&
          (step.contains(activeElement) ||
            activeElement.closest('[role="menu"]') !== null),
      );
    };
  });
  // The next point can bring other buttons than the one just pressed.
  const shownKey = useRef(contentKey);
  useLayoutSyncEffect(() => {
    if (shownKey.current === contentKey) {
      return;
    }
    shownKey.current = contentKey;
    if (stepRef.current !== null) {
      focusTitleIfLost(stepRef.current);
    }
  }, [contentKey]);
  return (
    <div
      className="bg-background flex h-full min-h-0 flex-1 flex-col"
      ref={stepRef}
    >
      {children}
    </div>
  );
};

/**
 * One step of the check: what is read scrolls, and the bar under it keeps its
 * places. The way back and where the reader is stand at its start, what they
 * can do at its end, and the main button closes it, as in a dialog.
 */
export const ReviewPage = ({
  main,
  onBack,
  others,
  place,
  contentKey,
  children,
}: {
  /** Names what is read, where one step moves through several: the next one
   *  starts at its top while the bar and its focus stay. */
  contentKey?: string;
  /** The one thing to do next. */
  main?: ReactNode;
  /** Leads to the step before, from the start of the bar. */
  onBack?: () => void;
  /** The quieter things to do, before it. */
  others?: ReactNode;
  /** The point on show, or how far the check has come. */
  place?: ReactNode;
  children: ReactNode;
}) => {
  const t = useTranslations("common");
  return (
    <ReviewStep contentKey={contentKey}>
      <ScrollArea className="min-h-0 flex-1" key={contentKey}>
        <div className="p-4">{children}</div>
      </ScrollArea>
      <div
        className={cn(
          "flex shrink-0 items-center gap-2 border-t px-4",
          TOOLBAR_ROW_HEIGHT,
        )}
      >
        <div className="flex min-w-0 flex-1 items-center gap-2">
          {onBack !== undefined && (
            <Button
              className="-ms-2.5"
              icon={<DirectionalIcon icon={ArrowLeftIcon} />}
              onClick={onBack}
              size="sm"
              variant="ghost"
            >
              {t("back")}
            </Button>
          )}
          {place}
        </div>
        <div className="flex shrink-0 items-center gap-1.5">
          {others}
          {main}
        </div>
      </div>
    </ReviewStep>
  );
};

/** The basis once it is settled: read, not changed. A check for neither side
 *  has no side to name. */
export const SettledReviewBasis = ({
  perspective,
  standards,
}: {
  perspective: ReviewPerspective;
  standards: readonly string[];
}) => {
  const t = useTranslations();
  const side =
    perspective.type === "party"
      ? t("inspector.review.start.side", {
          side: perspective.name ?? perspective.role,
        })
      : "";
  return (
    <TruncatedText
      className="text-muted-foreground text-sm leading-6"
      render={<BidiText as="div" />}
    >
      {[side, standards.filter((name) => name.length > 0).join(", ")]
        .filter((part) => part.length > 0)
        .join(" · ")}
    </TruncatedText>
  );
};

/** The page while its points load: the heading, the button, the rows. */
export const ReviewChecklistSkeleton = ({ rows }: { rows: number }) => {
  const t = useTranslations();
  return (
    <div
      aria-busy="true"
      aria-label={t("common.loading")}
      className="bg-background h-full overflow-hidden p-4"
      role="group"
    >
      <div className="space-y-1.5 px-1 pt-1 pb-4">
        <Skeleton className="h-8 w-3/5" />
        <Skeleton className="h-5 w-4/5" />
      </div>
      <List>
        {Array.from({ length: rows }, (_unused, index) => (
          <ListItemSkeleton index={index} key={index} />
        ))}
      </List>
    </div>
  );
};

/** A part of the basis line; pressing it changes it. */
const ValueTrigger = ({
  autoFocus = false,
  label,
  value,
}: {
  autoFocus?: boolean;
  label: string;
  value: string;
}) => (
  <MenuTrigger
    render={
      <Button
        aria-label={`${label}: ${value}`}
        autoFocus={autoFocus}
        className="max-w-3/5 min-w-0 shrink"
        size="sm"
        variant="ghost"
      />
    }
  >
    <TruncatedText
      className="text-muted-foreground"
      render={<BidiText as="span" />}
    >
      {value}
    </TruncatedText>
    <ChevronDownIcon />
  </MenuTrigger>
);

const NEUTRAL_KEY = "neutral";
/** The standard menu's entry for a check against documents alone. */
const NO_PLAYBOOK_KEY = "none";
const partyKey = (party: ReviewParty) => `${party.role}|${party.name ?? ""}`;

const SideMenu = ({
  parties,
  value,
  client,
  onChange,
}: {
  parties: readonly ReviewParty[];
  value: ReviewPerspective;
  client: ReviewPerspective | null;
  onChange: (perspective: ReviewPerspective) => void;
}) => {
  const t = useTranslations();
  // Enter hands focus back to the trigger; leaving the field does not.
  const [entry, setEntry] = useState<"closed" | "typing" | "confirmed">(
    "closed",
  );
  const [role, setRole] = useState("");
  const label = t("inspector.review.perspective.title");
  if (entry === "typing") {
    return (
      <Input
        aria-label={t("inspector.review.perspective.otherPlaceholder")}
        autoFocus
        className="my-1 w-full"
        onBlur={() => setEntry("closed")}
        onChange={(event) => {
          const next = customPerspectiveInput(event.target.value);
          setRole(next.rawRole);
          onChange(next.perspective);
        }}
        onKeyDown={(event) => {
          if (event.key === "Enter") {
            setEntry("confirmed");
          }
        }}
        placeholder={t("inspector.review.perspective.otherPlaceholder")}
        value={role}
      />
    );
  }
  return (
    <Menu>
      <ValueTrigger
        autoFocus={entry === "confirmed"}
        label={label}
        value={t("inspector.review.start.side", {
          side:
            value.type === "neutral"
              ? t("inspector.review.start.neitherSide")
              : (value.name ?? value.role),
        })}
      />
      <MenuPopup align="start" className="min-w-64">
        <MenuRadioGroup
          onValueChange={(key) => {
            const party = parties.find((item) => partyKey(item) === key);
            onChange(
              party === undefined
                ? NEUTRAL_PERSPECTIVE
                : { type: "party", ...party },
            );
          }}
          value={value.type === "neutral" ? NEUTRAL_KEY : partyKey(value)}
        >
          {parties.map((party) => (
            <MenuRadioItem key={partyKey(party)} value={partyKey(party)}>
              <span className="flex flex-col">
                <BidiText as="span">{party.name ?? party.role}</BidiText>
                <span className="text-muted-foreground text-xs">
                  {client !== null &&
                  isSamePerspective(client, { type: "party", ...party })
                    ? t("inspector.review.start.yourClient", {
                        role: party.role,
                      })
                    : party.role}
                </span>
              </span>
            </MenuRadioItem>
          ))}
          <MenuRadioItem value={NEUTRAL_KEY}>
            {t("inspector.review.start.neitherSideOption")}
          </MenuRadioItem>
        </MenuRadioGroup>
        <MenuSeparator />
        <MenuItem onClick={() => setEntry("typing")}>
          {t("inspector.review.perspective.other")}
        </MenuItem>
      </MenuPopup>
    </Menu>
  );
};

type ReviewStartProps = {
  playbooks: readonly PlaybookListItem[];
  target: { entityId: string; fileFieldId: string };
  workspaceId: string;
  /** The side remembered for this document; `null` when nobody chose one. */
  perspective: ReviewPerspective | null;
  onPerspectiveChange: (perspective: ReviewPerspective) => void;
  onReview: (
    setup: ReviewSetup,
    seededPositions: Position[],
    mode: ReviewStartMode,
  ) => void;
  chatSection: ReactNode;
  historySection: ReactNode;
};

/** The playbook in use: untouched, chosen, or deliberately none. */
/** Everything a document can be checked against, before anything is chosen. */
const StandardChoices = ({
  playbooks,
  onPickPlaybook,
  onPickDocument,
}: {
  playbooks: readonly PlaybookListItem[];
  onPickPlaybook: (id: PlaybookListItem["id"]) => void;
  onPickDocument: () => void;
}) => {
  const t = useTranslations();
  return (
    <List>
      {playbooks.map((item) => (
        <ListItem
          key={item.id}
          render={
            <Button onClick={() => onPickPlaybook(item.id)} variant="plain" />
          }
        >
          <ListItemMedia>
            <ClipboardCheckIcon />
          </ListItemMedia>
          <ListItemContent>
            <ListItemTitle>{item.name}</ListItemTitle>
            {item.description !== null && item.description.length > 0 && (
              <ListItemDescription variant="paragraph">
                {item.description}
              </ListItemDescription>
            )}
          </ListItemContent>
        </ListItem>
      ))}
      <ListItem render={<Button onClick={onPickDocument} variant="plain" />}>
        <ListItemMedia>
          <FileTextIcon />
        </ListItemMedia>
        <ListItemContent>
          <ListItemTitle>
            {t("inspector.review.start.trustedDocument")}
          </ListItemTitle>
          <ListItemDescription>
            {t("inspector.review.start.trustedDocumentHint")}
          </ListItemDescription>
        </ListItemContent>
      </ListItem>
      {playbooks.length === 0 && (
        <ListItem render={<Link to="/knowledge/playbooks" />}>
          <ListItemMedia>
            <PlusIcon />
          </ListItemMedia>
          <ListItemContent>
            <ListItemTitle>
              {t("knowledge.playbooks.createPlaybook")}
            </ListItemTitle>
            <ListItemDescription>
              {t("inspector.review.start.playbookHint")}
            </ListItemDescription>
          </ListItemContent>
        </ListItem>
      )}
    </List>
  );
};

/**
 * One point, wherever the check lists what it will look at. At rest it is only
 * the point; how much it weighs and leaving it out appear with the pointer or
 * the focus. Left out, it keeps its place and its way back.
 */
export const PointRow = ({
  point,
  onToggle,
  onSeverityChange,
  leftOut = false,
  children,
}: {
  point: Position;
  leftOut?: boolean | undefined;
  /** Omitted while the list is still being written. */
  onToggle?: (() => void) | undefined;
  onSeverityChange?: ((severity: PositionSeverity) => void) | undefined;
  /** The words of a document the point was taken from. */
  children?: ReactNode;
}) => {
  const t = useTranslations();
  // Two lines say what the point is; pressing them reads the rest in place.
  const [open, setOpen] = useState(false);
  const standard = pointStandard(point) ?? point.guidance ?? null;
  return (
    <ListItem className="group relative items-start">
      <ListItemContent>
        <ListItemTitle>
          <span className={cn(leftOut && "text-muted-foreground line-through")}>
            {point.issue}
          </span>
        </ListItemTitle>
        {standard !== null && !leftOut && (
          <Button
            aria-expanded={open}
            className="block w-full"
            onClick={() => setOpen(!open)}
            variant="plain"
          >
            <TruncatedText
              className="text-muted-foreground text-start text-sm leading-5 text-pretty"
              hint={false}
              lines={open ? "none" : 2}
              render={<BidiText as="span" />}
            >
              {standard}
            </TruncatedText>
          </Button>
        )}
        {!leftOut && children}
      </ListItemContent>
      {onToggle !== undefined && (
        <span
          className={cn(
            "flex items-center gap-1",
            !leftOut &&
              "bg-background absolute end-3 top-2 rounded-md opacity-0 transition-opacity group-focus-within:opacity-100 group-hover:opacity-100 pointer-coarse:static pointer-coarse:opacity-100",
          )}
        >
          {!leftOut &&
            onSeverityChange !== undefined &&
            point.mode === "graded" && (
              <SeverityChip
                onChange={onSeverityChange}
                severity={point.severity}
              />
            )}
          <Button onClick={onToggle} size="xs" variant="ghost">
            {leftOut
              ? t("inspector.review.start.putBack")
              : t("inspector.review.start.leaveOut")}
          </Button>
        </span>
      )}
    </ListItem>
  );
};

/** A read that failed, with its retry; its wait shows where its answer goes. */
const ReadFailure = <TData, TError>(
  props: Pick<QueryViewFeedbackProps<TData, TError>, "message" | "view">,
) => (props.view.type === "pending" ? null : <QueryViewFeedback {...props} />);

/** The documents a check compares with, each with its way out. */
const ReferenceList = ({
  references,
  onRemove,
}: {
  references: readonly ReferenceFile[];
  onRemove: (fileFieldId: string) => void;
}) => {
  const t = useTranslations();
  if (references.length === 0) {
    return null;
  }
  return (
    <ListGroup>
      <ListGroupHeader>
        <ListGroupTitle>
          {t("inspector.review.start.documentsLabel")}
        </ListGroupTitle>
      </ListGroupHeader>
      <List>
        {references.map((reference) => (
          <ListItem key={reference.fileFieldId}>
            <DocumentIcon
              className="size-4 shrink-0"
              mimeType={DOCX_MIME_TYPE}
            />
            <ListItemContent>
              <ListItemTitle>{reference.name}</ListItemTitle>
              <ListItemDescription>
                {reference.workspaceName ??
                  t("inspector.review.fromThisMatter")}
              </ListItemDescription>
            </ListItemContent>
            <ListItemActions>
              <Button
                aria-label={t("inspector.review.removeReference", {
                  name: reference.name,
                })}
                onClick={() => onRemove(reference.fileFieldId)}
                size="icon-sm"
                variant="ghost"
              >
                <XIcon />
              </Button>
            </ListItemActions>
          </ListItem>
        ))}
      </List>
    </ListGroup>
  );
};

type PlaybookChoice =
  { type: "proposed" } | { type: "chosen"; id: string } | { type: "none" };

export const ReviewStart = ({
  playbooks,
  target,
  workspaceId,
  perspective: rememberedPerspective,
  onPerspectiveChange,
  onReview,
  chatSection,
  historySection,
}: ReviewStartProps) => {
  const t = useTranslations();
  const user = useAuthenticatedUser();
  const queryClient = useQueryClient();
  const [choice, setChoice] = useState<PlaybookChoice>({ type: "proposed" });
  const [references, setReferences] = useState<ReferenceFile[]>([]);
  const [leftOut, setLeftOut] = useState<ReadonlySet<string>>(() => new Set());
  const [pickerOpen, setPickerOpen] = useState(false);

  const recentView = queryView(
    useQuery(recentPlaybooksOptions(user.activeOrganizationId, user.id)),
  );
  useQueryViewError(recentView, "ReviewStart:recent");
  const matterView = queryView(useQuery(workspaceOptions(workspaceId)));
  useQueryViewError(matterView, "ReviewStart:matter");
  const partiesView = queryView(
    useQuery({
      ...documentReviewPartiesDetectOptions(
        { workspaceId, ...target },
        queryClient,
      ),
      select: (answer) => (answer.type === "cached" ? answer.parties : []),
    }),
  );
  useQueryViewError(partiesView, "ReviewStart:parties");
  const parties = partiesView.type === "items" ? partiesView.items : [];
  const client = clientPerspective(
    parties,
    matterView.type === "items"
      ? (matterView.items.client?.displayName ?? null)
      : null,
  );
  const perspective = rememberedPerspective ?? client ?? NEUTRAL_PERSPECTIVE;

  const proposed = proposedPlaybookId(
    playbooks,
    recentView.type === "items" ? recentView.items.items : [],
  );
  const playbookId = {
    proposed,
    chosen: choice.type === "chosen" ? choice.id : null,
    none: null,
  }[choice.type];
  const playbook = playbooks.find(({ id }) => id === playbookId);
  const detailView = queryView(
    useQuery({
      ...playbookDetailOptions(user.activeOrganizationId, playbookId ?? ""),
      enabled: playbookId !== null,
    }),
  );
  useQueryViewError(detailView, "ReviewStart:playbook");
  const points =
    playbookId !== null && detailView.type === "items"
      ? detailView.items.positions.items.filter(({ enabled }) => enabled)
      : [];
  const kept = points.filter(({ sourceId }) => !leftOut.has(sourceId));
  const pointsReady = playbookId === null || detailView.type === "items";
  const canStart = pointsReady && (kept.length > 0 || references.length > 0);

  const start = (mode: ReviewStartMode) =>
    onReview(
      { ...emptyReviewSetup(), playbookId, perspective, references },
      kept,
      mode,
    );
  const choosePlaybook = (next: PlaybookChoice) => {
    setChoice(next);
    setLeftOut(new Set());
  };
  const toggleLeftOut = (sourceId: string) =>
    setLeftOut((current) => {
      const next = new Set(current);
      if (!next.delete(sourceId)) {
        next.add(sourceId);
      }
      return next;
    });
  const addReference = (reference: ReferenceFile) => {
    if (reference.fileFieldId === target.fileFieldId) {
      notifyUserProblem("expected", t("inspector.review.targetAsReference"));
      return;
    }
    setReferences((current) =>
      current.some(({ fileFieldId }) => fileFieldId === reference.fileFieldId)
        ? current
        : [...current, reference],
    );
  };
  const atLimit = references.length >= DOCUMENT_REVIEW_LIMITS.referencesMax;
  const nothingChosen = playbookId === null && references.length === 0;

  const picker = (
    <SearchDialog
      initialQuery=""
      mode={{
        type: "pick",
        mimeTypes: [DOCX_MIME_TYPE],
        excludeEntityIds: [
          target.entityId,
          ...references.map(({ entityId }) => entityId),
        ],
        onPick: (document) =>
          addReference({ ...document, fileName: document.name }),
      }}
      onOpenChange={setPickerOpen}
      open={pickerOpen}
    />
  );

  if (nothingChosen) {
    return (
      <ReviewStep>
        <ScrollArea className="min-h-0 flex-1">
          <div className="p-4">
            <ReviewHead title={t("inspector.review.start.chooseTitle")} />
            <StandardChoices
              onPickDocument={() => {
                // Only the documents: a playbook proposed while they are
                // being picked does not join in.
                choosePlaybook({ type: "none" });
                setPickerOpen(true);
              }}
              onPickPlaybook={(id) => choosePlaybook({ type: "chosen", id })}
              playbooks={playbooks}
            />
            {picker}
            <div className="pt-5">{chatSection}</div>
            {historySection}
          </div>
        </ScrollArea>
      </ReviewStep>
    );
  }

  const title = (() => {
    if (playbookId === null) {
      return t("inspector.review.start.compareTitle", {
        count: references.length,
      });
    }
    // Unread points are not "0 points".
    return pointsReady || playbook === undefined
      ? t("inspector.review.start.points", { count: kept.length })
      : playbook.name;
  })();
  const notReadyReason =
    detailView.type === "error"
      ? t("common.somethingWentWrong")
      : t("knowledge.playbooks.loading");

  return (
    <ReviewPage
      main={
        <Button
          disabled={!canStart}
          disabledReason={
            pointsReady
              ? t("inspector.review.selectPositionFirst")
              : notReadyReason
          }
          onClick={() => start(REVIEW_START_MODE.immediate)}
          size="sm"
        >
          {playbookId === null
            ? t("fileDetail.compare")
            : t("inspector.review.start.check")}
        </Button>
      }
      others={
        references.length > 0 && (
          <Button
            disabled={!canStart}
            disabledReason={notReadyReason}
            onClick={() => start(REVIEW_START_MODE.confirmFirst)}
            size="sm"
            variant="ghost"
          >
            {t("inspector.review.start.pointsFirst")}
          </Button>
        )
      }
    >
      <ReviewHead
        basis={
          <div className="-ms-2.5 flex min-w-0 items-center">
            <SideMenu
              client={client}
              onChange={onPerspectiveChange}
              parties={parties}
              value={perspective}
            />
            <Menu>
              <ValueTrigger
                label={t("inspector.review.start.standardLabel")}
                value={
                  playbook?.name ??
                  t("workspaces.documentsCount", {
                    count: references.length,
                  })
                }
              />
              <MenuPopup align="start" className="min-w-64">
                <MenuRadioGroup
                  onValueChange={(id: string) =>
                    choosePlaybook(
                      id === NO_PLAYBOOK_KEY
                        ? { type: "none" }
                        : { type: "chosen", id },
                    )
                  }
                  value={playbookId ?? NO_PLAYBOOK_KEY}
                >
                  {playbooks.map((item) => (
                    <MenuRadioItem key={item.id} value={item.id}>
                      <BidiText as="span">{item.name}</BidiText>
                    </MenuRadioItem>
                  ))}
                  {references.length > 0 && (
                    <MenuRadioItem value={NO_PLAYBOOK_KEY}>
                      {t("inspector.review.start.documentsOnly")}
                    </MenuRadioItem>
                  )}
                </MenuRadioGroup>
                <MenuSeparator />
                <MenuItem
                  disabled={atLimit}
                  onClick={() => setPickerOpen(true)}
                >
                  <FileTextIcon />
                  {t("inspector.review.start.addDocument")}
                </MenuItem>
              </MenuPopup>
            </Menu>
          </div>
        }
        title={title}
      />
      {picker}
      <ReadFailure
        message={t("inspector.review.start.partiesFailed")}
        view={partiesView}
      />
      {playbookId !== null && <ReadFailure view={detailView} />}
      <div className="space-y-5">
        <ReferenceList
          onRemove={(removed) =>
            setReferences((current) =>
              current.filter(({ fileFieldId }) => fileFieldId !== removed),
            )
          }
          references={references}
        />
        {playbookId !== null && detailView.type !== "error" && (
          <ListGroup>
            {references.length > 0 && (
              <ListGroupHeader>
                <ListGroupTitle>
                  {t("inspector.review.start.pointsLabel")}
                </ListGroupTitle>
              </ListGroupHeader>
            )}
            <List>
              {pointsReady
                ? points.map((point) => (
                    <PointRow
                      key={point.sourceId}
                      leftOut={leftOut.has(point.sourceId)}
                      onToggle={() => toggleLeftOut(point.sourceId)}
                      point={point}
                    />
                  ))
                : [0, 1, 2, 3, 4, 5].map((index) => (
                    <ListItemSkeleton index={index} key={index} />
                  ))}
            </List>
          </ListGroup>
        )}
        {chatSection}
        {historySection}
      </div>
    </ReviewPage>
  );
};
