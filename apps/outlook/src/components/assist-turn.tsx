import { useState } from "react";

import { panic, Result } from "better-result";

import {
  AGENT_HARNESS_NAMES,
  type AIRanOn,
} from "@stll/api-contract/ai-execution";
import { documentFormat } from "@stll/api-contract/document-format";
import { copyToClipboard } from "@stll/clipboard";
import { Button } from "@stll/ui/components/button";
import { Skeleton } from "@stll/ui/components/skeleton";
import { Textarea } from "@stll/ui/components/textarea";
import { CopyButton } from "@stll/ui/copy-button";
import { DocumentMark, isDocumentMarkKind } from "@stll/ui/document-mark";
import {
  AlertTriangleIcon,
  FileIcon,
  PaperclipIcon,
  UsersIcon,
} from "@stll/ui/icons";
import { List, ListItem, ListItemContent, ListItemTitle } from "@stll/ui/list";
import { SkillMark } from "@stll/ui/skill-mark";
import { StatusMark } from "@stll/ui/status-mark";

import { runReplyChecks } from "@/checks";
import { PaneRow, RowMark } from "@/components/panel";
import type { Translate } from "@/components/panel";
import { StellaLink } from "@/components/stella-link";
import { env } from "@/env";
import type { AssistTurn, AssistTurnState } from "@/hooks/assist-turns.logic";
import type {
  MessageActionResult,
  RunOnMessage,
} from "@/hooks/message-actions.logic";
import type { AskEmailSource } from "@/lib/api-schemas";
import {
  buildChatUrl,
  buildSavedEmailUrl,
  buildSkillsUrl,
} from "@/lib/saved-email-url";
import { type DraftPlacement, placeDraft } from "@/outlook";
import type { DraftCheck, MailSnapshot } from "@/types";

const copyText = async (value: string): Promise<boolean> =>
  Result.isOk(await copyToClipboard(value));

/**
 * Plain-text paragraphs: blank lines split them, single breaks stay. Each
 * keeps where it starts in the answer, a key no two paragraphs share.
 */
const paragraphs = (text: string): { offset: number; text: string }[] =>
  [...text.matchAll(/[^\n](?:[^\n]|\n(?!\s*\n))*/gu)]
    .map((match) => ({ offset: match.index, text: match[0].trim() }))
    .filter((paragraph) => paragraph.text.length > 0);

/** Brings a turn to the top of the pane, so its answer is read from its
 *  start. Called as an element appears: with the question, then the answer. */
const showTurn = (element: HTMLElement | null) => {
  element?.closest("article")?.scrollIntoView({ block: "start" });
};

type TurnProps = {
  /** The pane still shows the former email: its draft can only be read. */
  isCatchingUp: boolean;
  /** The latest thing asked, whose next step leads the pane. */
  isNewest: boolean;
  onPlacedChange: (isPlaced: boolean) => void;
  onRetry: (() => void) | null;
  runOnMessage: RunOnMessage;
  snapshot: MailSnapshot;
  t: Translate;
  turn: AssistTurn;
};

/** One thing the assistant was asked, and what came back. */
export const AssistTurnView = (props: TurnProps) => (
  <article
    aria-label={props.turn.prompt || props.turn.skill?.name}
    className="flex scroll-mt-14 flex-col gap-4"
  >
    <div
      className="bg-secondary ms-auto flex w-fit max-w-[85%] flex-col gap-1 rounded-2xl px-4 py-2.5 text-sm"
      ref={showTurn}
    >
      {props.turn.skill === null ? null : (
        <p className="text-muted-foreground flex items-start gap-1.5 text-xs">
          <SkillMark icon={props.turn.skill.icon} size={16} />
          <bdi className="min-w-0 wrap-anywhere">{props.turn.skill.name}</bdi>
        </p>
      )}
      {props.turn.prompt === "" ? null : (
        <p className="wrap-anywhere whitespace-pre-line" dir="auto">
          {props.turn.prompt}
        </p>
      )}
    </div>
    <TurnBody {...props} />
    {props.turn.kind === "draft" &&
    props.turn.state.type === "ready" &&
    props.turn.skill !== null ? (
      <div className="self-start">
        <StellaLink
          variant="ghost"
          href={buildChatUrl(env.webOrigin, props.turn.skill.chat)}
        >
          {props.t("continueInStella")}
        </StellaLink>
      </div>
    ) : null}
  </article>
);

const TurnBody = ({ onRetry, t, turn, ...rest }: TurnProps) => {
  const { state } = turn;
  if (state.type === "loading") {
    return (
      <div
        aria-label={t("working")}
        className="grid gap-2.5 px-1"
        role="status"
      >
        <Skeleton className="h-3.5 w-full" />
        <Skeleton className="h-3.5 w-11/12" />
        <Skeleton className="h-3.5 w-3/4" />
      </div>
    );
  }
  if (state.type === "error") {
    const message =
      state.next === "retry" && !onRetry ? t("skillNotFound") : state.message;
    return (
      <List>
        <PaneRow
          action={
            <FailureAction
              skill={turn.skill}
              next={state.next}
              onRetry={onRetry}
              t={t}
            />
          }
          mark={<StatusMark status="failed" />}
          note={state.next === "chat" ? null : message}
          role="alert"
        >
          {state.next === "chat" ? state.message : t("noAnswer")}
        </PaneRow>
      </List>
    );
  }
  return turn.kind === "draft" ? (
    <DraftBody {...rest} draft={state.text} ranOn={state.ranOn} t={t} />
  ) : (
    <AnswerBody
      skill={turn.skill}
      ranOn={state.ranOn}
      sources={state.sources}
      t={t}
      text={state.text}
    />
  );
};

const FailureAction = ({
  skill,
  next,
  onRetry,
  t,
}: {
  skill: AssistTurn["skill"];
  next: Extract<AssistTurnState, { type: "error" }>["next"];
  onRetry: (() => void) | null;
  t: Translate;
}) => {
  switch (next) {
    case "retry":
      return onRetry === null ? null : (
        <Button onClick={onRetry} size="sm" variant="outline">
          {t("tryAgain")}
        </Button>
      );
    case "chat":
      return skill === null ? null : (
        <StellaLink href={buildSkillsUrl(env.webOrigin)}>
          {t("moreSkills")}
        </StellaLink>
      );
    case "none":
      return null;
    default:
      next satisfies never;
      return panic("Unknown step after a failed answer");
  }
};

/**
 * Where an answer ran, said under it when the member's computer gave it;
 * an answer from stella's cloud says nothing.
 */
const RanOnLine = ({ ranOn, t }: { ranOn: AIRanOn; t: Translate }) =>
  ranOn.target === "desktop" ? (
    <p className="text-muted-foreground px-1 text-xs">
      {t("ranOnYourComputer", {
        harness: AGENT_HARNESS_NAMES[ranOn.harness],
      })}
    </p>
  ) : null;

const AnswerBody = ({
  skill,
  ranOn,
  sources,
  t,
  text,
}: {
  ranOn: AIRanOn;
  skill: AssistTurn["skill"];
  sources: AskEmailSource[];
  t: Translate;
  text: string;
}) => (
  <div className="flex flex-col gap-3" ref={showTurn}>
    <div
      className="flex flex-col gap-2 px-1 text-sm/6 text-pretty wrap-anywhere"
      dir="auto"
    >
      {paragraphs(text).map((paragraph) => (
        <p className="whitespace-pre-line" key={paragraph.offset}>
          {paragraph.text}
        </p>
      ))}
    </div>
    {sources.length > 0 ? (
      <List aria-label={t("sources")}>
        {sources.map((source) => (
          <ListItem
            className="px-3"
            key={source.entityId}
            render={
              <a
                href={buildSavedEmailUrl({
                  baseUrl: env.webOrigin,
                  entityId: source.entityId,
                  fieldId: source.fieldId,
                  workspaceId: source.workspaceId,
                })}
                rel="noreferrer"
                target="_blank"
              />
            }
          >
            <RowMark>
              <SourceMark title={source.title} />
            </RowMark>
            <ListItemContent>
              <ListItemTitle>
                <bdi>{source.title}</bdi>
              </ListItemTitle>
            </ListItemContent>
            <span className="text-muted-foreground text-xs tabular-nums">
              [{source.number}]
            </span>
          </ListItem>
        ))}
      </List>
    ) : null}
    <RanOnLine ranOn={ranOn} t={t} />
    <div className="text-muted-foreground flex flex-wrap items-center gap-1 [&_a]:px-1.5 [&_a]:text-xs [&_button]:px-1.5 [&_button]:text-xs">
      <CopyButton
        className="-ms-1 self-start"
        copiedLabel={t("copied")}
        iconOnly={!skill}
        label={t("copy")}
        onCopy={async () => await copyText(text)}
        size={skill ? "sm" : "icon-xs"}
        variant="ghost"
      />
      {skill ? (
        <StellaLink
          variant="ghost"
          href={buildChatUrl(env.webOrigin, skill.chat)}
        >
          {t("continueInStella")}
        </StellaLink>
      ) : null}
    </div>
  </div>
);

/** A document's own mark by its name, else a plain page. */
const SourceMark = ({ title }: { title: string }) => {
  const { mark } = documentFormat(null, title);
  return isDocumentMarkKind(mark) ? (
    <DocumentMark className="size-5" kind={mark} />
  ) : (
    <FileIcon className="size-4" />
  );
};

type ConfirmedPlacement = Exclude<DraftPlacement, "unconfirmed">;

type Placement =
  | { draft: string; type: "placing" }
  | { draft: string; type: "placed"; value: ConfirmedPlacement }
  | { draft: string; type: "unconfirmed" }
  | { draft: string; message: string; type: "error" };

const DraftBody = ({
  draft: initialDraft,
  isCatchingUp,
  isNewest,
  onPlacedChange,
  ranOn,
  runOnMessage,
  snapshot,
  t,
}: Pick<
  TurnProps,
  | "isCatchingUp"
  | "isNewest"
  | "onPlacedChange"
  | "runOnMessage"
  | "snapshot"
  | "t"
> & { draft: string; ranOn: AIRanOn }) => {
  const [draft, setDraft] = useState(initialDraft);
  const [placement, setPlacement] = useState<Placement | null>(null);
  // The text last prepended to the open draft. Outlook gives no handle to
  // take it back out, so the same text is never inserted twice.
  const [inBody, setInBody] = useState<string | null>(null);
  // A placement reports on the text it placed; editing after it clears it.
  const current = placement?.draft === draft ? placement : null;
  const checks = runReplyChecks({ draft, snapshot });
  const placing = placement?.type === "placing";
  const alreadyInBody = inBody === draft;

  const placementDisabledReason = () => {
    if (placing) {
      return t("placingDraft");
    }
    if (alreadyInBody) {
      return t("inserted");
    }
    return draft.trim().length === 0 ? t("enterDraftText") : undefined;
  };
  const disabledReason = placementDisabledReason();

  const place = () => {
    if (placing || alreadyInBody) {
      return;
    }
    setPlacement({ draft, type: "placing" });
    const settled = (result: MessageActionResult<DraftPlacement>) => {
      if (result.type !== "done") {
        setPlacement(null);
        return;
      }
      const { value } = result;
      if (value === "unconfirmed") {
        setPlacement({ draft, type: "unconfirmed" });
        return;
      }
      if (value === "composeBody") {
        setInBody(draft);
      }
      setPlacement({ draft, type: "placed", value });
      onPlacedChange(true);
    };
    runOnMessage("place", async (selected) => await placeDraft(draft, selected))
      .then(settled)
      .catch((error: unknown) =>
        setPlacement({
          draft,
          message:
            error instanceof Error ? error.message : t("draftPlacementError"),
          type: "error",
        }),
      );
  };

  return (
    <div className="flex flex-col gap-2" ref={showTurn}>
      <List>
        <li className="px-4 py-3 [&_textarea]:text-sm/5">
          <Textarea
            appearance="composer"
            aria-label={t("draftLabel")}
            dir="auto"
            onChange={(event) => {
              setDraft(event.currentTarget.value);
              onPlacedChange(false);
            }}
            readOnly={isCatchingUp}
            value={draft}
          />
        </li>
        {checks.map((check) => (
          <CheckRow check={check} key={check.type} t={t} />
        ))}
        {inBody !== null && !alreadyInBody ? (
          <PaneRow className="min-h-0 py-2.5" mark={<WarningMark />}>
            {t("earlierDraftInserted")}
          </PaneRow>
        ) : null}
        {current?.type === "unconfirmed" ? (
          <PaneRow
            className="min-h-0 py-2.5"
            mark={<WarningMark />}
            role="alert"
          >
            {t("draftPlacementUnconfirmed")}
          </PaneRow>
        ) : null}
        {current?.type === "error" ? (
          <PaneRow
            className="min-h-0 py-2.5"
            mark={<StatusMark status="failed" />}
            note={current.message}
            role="alert"
          >
            {t("draftPlacementError")}
          </PaneRow>
        ) : null}
        <li className="flex min-h-14 items-center gap-3 px-3 py-2.5">
          {current?.type === "placed" ? (
            <span
              className="flex min-w-0 items-center gap-3 text-sm"
              role="status"
            >
              <RowMark>
                <StatusMark className="text-success-foreground" status="done" />
              </RowMark>
              {placementLabel(current.value, t)}
            </span>
          ) : (
            <DraftDates checks={checks} t={t} />
          )}
          {alreadyInBody ? null : (
            <Button
              className="ms-auto shrink-0"
              disabled={disabledReason !== undefined}
              disabledReason={disabledReason}
              loading={placing}
              onClick={place}
              size="sm"
              variant={
                isNewest && current?.type !== "placed" ? "default" : "outline"
              }
            >
              {placeLabel(current, snapshot.mode, t)}
            </Button>
          )}
        </li>
      </List>
      <RanOnLine ranOn={ranOn} t={t} />
    </div>
  );
};

const WarningMark = () => (
  <AlertTriangleIcon
    aria-hidden="true"
    className="text-warning-foreground size-4"
  />
);

const CheckRow = ({ check, t }: { check: DraftCheck; t: Translate }) => {
  switch (check.type) {
    case "attachment":
      return (
        <PaneRow
          className="min-h-0 py-2.5"
          mark={<PaperclipIcon className="text-warning-foreground size-4" />}
        >
          {t("draftNoAttachment")}
        </PaneRow>
      );
    case "external":
      return (
        <PaneRow
          className="min-h-0 py-2.5"
          mark={<UsersIcon className="size-4" />}
        >
          {t.rich("goesOutside", {
            emails: (chunks) => <bdi>{chunks}</bdi>,
            list: check.emails.join(", "),
          })}
        </PaneRow>
      );
    case "dates":
      // Beside the button, where the last look before sending goes.
      return null;
    default:
      check satisfies never;
      return panic("Unknown draft check");
  }
};

/** The date with no line break between its day and its month: "8 January",
 *  "January 8", "8th of January". */
const withDayBesideMonth = (date: string): string =>
  date.replace(
    /(?<=\p{Nd}\S{0,4}(?:\s+(?:of|de))?)\s+(?=\p{L})|(?<=\p{L}\.?)\s+(?=\p{Nd}{1,2}(?!\p{Nd}))/gu,
    "\u00a0",
  );

const DraftDates = ({ checks, t }: { checks: DraftCheck[]; t: Translate }) => {
  const check = checks.find(({ type }) => type === "dates");
  return check?.type === "dates" ? (
    <span className="text-muted-foreground min-w-0 ps-1 text-sm text-pretty">
      {t.rich("draftDates", {
        count: check.dates.length,
        dates: (chunks) => <bdi>{chunks}</bdi>,
        list: check.dates.map(withDayBesideMonth).join(", "),
      })}
    </span>
  ) : null;
};

const placementLabel = (value: ConfirmedPlacement, t: Translate): string => {
  switch (value) {
    case "composeBody":
      return t("inserted");
    case "replyForm":
      return t("replyOpened");
    case "clipboard":
      return t("copiedToClipboard");
    default:
      value satisfies never;
      return panic("Unknown draft placement");
  }
};

const placeLabel = (
  placement: Placement | null,
  mode: MailSnapshot["mode"],
  t: Translate,
): string => {
  if (placement?.type === "placed") {
    return placement.value === "clipboard" ? t("copyAgain") : t("openAgain");
  }
  return mode === "compose" ? t("insert") : t("openAsReply");
};
