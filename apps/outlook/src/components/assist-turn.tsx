import { useState } from "react";

import { Result } from "better-result";

import {
  AGENT_HARNESS_NAMES,
  type AIRanOn,
} from "@stll/api-contract/ai-execution";
import { copyToClipboard } from "@stll/clipboard";
import { Button } from "@stll/ui/components/button";
import { Skeleton } from "@stll/ui/components/skeleton";
import { Textarea } from "@stll/ui/components/textarea";
import { CopyButton } from "@stll/ui/copy-button";
import { Heading } from "@stll/ui/heading";
import {
  AiActionIcon,
  CheckIcon,
  ExternalLinkIcon,
  MailIcon,
  MessageCircleQuestionIcon,
  TextQuoteIcon,
} from "@stll/ui/icons";
import {
  List,
  ListItem,
  ListItemActions,
  ListItemContent,
  ListItemMedia,
  ListItemTitle,
} from "@stll/ui/list";

import { runReplyChecks } from "@/checks";
import { CheckRow } from "@/components/check-row";
import { Notice } from "@/components/notice";
import type { Translate } from "@/components/panel";
import { env } from "@/env";
import type { AssistKind, AssistTurn } from "@/hooks/assist-turns.logic";
import type {
  MessageActionResult,
  RunOnMessage,
} from "@/hooks/message-actions.logic";
import type { AskEmailSource } from "@/lib/api-schemas";
import { buildSavedEmailUrl } from "@/lib/saved-email-url";
import { type DraftPlacement, placeDraft } from "@/outlook";
import type { MailSnapshot } from "@/types";

const KIND_ICON = {
  answer: MessageCircleQuestionIcon,
  draft: AiActionIcon,
  summary: TextQuoteIcon,
} as const satisfies Record<AssistKind, unknown>;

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

/** One thing the assistant was asked, and what came back. */
export const AssistTurnView = ({
  runOnMessage,
  onRetry,
  snapshot,
  t,
  turn,
}: {
  runOnMessage: RunOnMessage;
  onRetry: () => void;
  snapshot: MailSnapshot;
  t: Translate;
  turn: AssistTurn;
}) => {
  const Icon = KIND_ICON[turn.kind];
  return (
    <article className="flex flex-col gap-2">
      <Heading
        className="flex min-w-0 items-start gap-1.5 px-1"
        level={3}
        tone="muted"
        variant="note"
      >
        <Icon aria-hidden="true" className="mt-0.5 size-3.5 shrink-0" />
        <span className="line-clamp-2 text-pretty">{turn.prompt}</span>
      </Heading>
      <TurnBody
        runOnMessage={runOnMessage}
        onRetry={onRetry}
        snapshot={snapshot}
        t={t}
        turn={turn}
      />
    </article>
  );
};

const TurnBody = ({
  runOnMessage,
  onRetry,
  snapshot,
  t,
  turn,
}: {
  runOnMessage: RunOnMessage;
  onRetry: () => void;
  snapshot: MailSnapshot;
  t: Translate;
  turn: AssistTurn;
}) => {
  const { state } = turn;
  if (state.type === "loading") {
    return (
      <div
        aria-label={t("working")}
        className="grid gap-2.5 px-1 py-1"
        role="status"
      >
        <Skeleton className="h-3.5 w-full" />
        <Skeleton className="h-3.5 w-11/12" />
        <Skeleton className="h-3.5 w-3/4" />
      </div>
    );
  }
  if (state.type === "error") {
    return (
      <Notice role="alert" title={t("aiUnavailable")} tone="risk">
        <p>{state.message}</p>
        <Button className="mt-1" onClick={onRetry} size="xs" variant="outline">
          {t("tryAgain")}
        </Button>
      </Notice>
    );
  }
  if (turn.kind === "draft") {
    return (
      <DraftBody
        runOnMessage={runOnMessage}
        draft={state.text}
        ranOn={state.ranOn}
        snapshot={snapshot}
        t={t}
      />
    );
  }
  return (
    <AnswerBody
      ranOn={state.ranOn}
      sources={state.sources}
      t={t}
      text={state.text}
    />
  );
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
  ranOn,
  sources,
  t,
  text,
}: {
  ranOn: AIRanOn;
  sources: AskEmailSource[];
  t: Translate;
  text: string;
}) => (
  <div className="flex flex-col gap-2">
    <div className="flex flex-col gap-2 px-1 text-sm/6 text-pretty">
      {paragraphs(text).map((paragraph) => (
        <p className="whitespace-pre-line" key={paragraph.offset}>
          {paragraph.text}
        </p>
      ))}
    </div>
    <RanOnLine ranOn={ranOn} t={t} />
    {sources.length > 0 ? (
      <List aria-label={t("sources")}>
        {sources.map((source) => (
          <ListItem className="min-h-0 px-3 py-2" key={source.entityId}>
            <ListItemMedia className="size-7 text-xs font-medium tabular-nums">
              {source.number}
            </ListItemMedia>
            <ListItemContent>
              <ListItemTitle>
                <bdi>{source.title}</bdi>
              </ListItemTitle>
            </ListItemContent>
            <ListItemActions>
              <Button
                aria-label={t("openSource", { title: source.title })}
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
                size="icon-xs"
                variant="ghost"
              >
                <ExternalLinkIcon />
              </Button>
            </ListItemActions>
          </ListItem>
        ))}
      </List>
    ) : null}
    <div className="flex">
      <CopyButton
        copiedLabel={t("copied")}
        label={t("copy")}
        onCopy={async () => await copyText(text)}
        size="xs"
        variant="ghost"
      />
    </div>
  </div>
);

type ConfirmedPlacement = Exclude<DraftPlacement, "unconfirmed">;

type Placement =
  | { draft: string; type: "placing" }
  | { draft: string; type: "placed"; value: ConfirmedPlacement }
  | { draft: string; type: "unconfirmed" }
  | { draft: string; message: string; type: "error" };

const DraftBody = ({
  runOnMessage,
  draft: initialDraft,
  ranOn,
  snapshot,
  t,
}: {
  runOnMessage: RunOnMessage;
  draft: string;
  ranOn: AIRanOn;
  snapshot: MailSnapshot;
  t: Translate;
}) => {
  const [draft, setDraft] = useState(initialDraft);
  const [placement, setPlacement] = useState<Placement | null>(null);
  // The text last prepended to the open draft. Outlook gives no handle to
  // take it back out, so the same text is never inserted twice.
  const [inBody, setInBody] = useState<string | null>(null);
  // A placement reports on the text it placed; editing after it clears it.
  const current = placement?.draft === draft ? placement : null;
  const checks = runReplyChecks({ draft, snapshot, t });
  const placing = placement?.type === "placing";
  const alreadyInBody = inBody === draft;

  const placementDisabledReason = () => {
    if (placing) {
      return t("placingDraft");
    }
    if (alreadyInBody) {
      return t("insertedIntoDraft");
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
    <div className="flex flex-col gap-2">
      <Textarea
        aria-label={t("draftLabel")}
        className="text-sm [&_textarea]:min-h-40"
        onChange={(event) => setDraft(event.currentTarget.value)}
        value={draft}
      />
      <RanOnLine ranOn={ranOn} t={t} />
      {checks.length > 0 ? (
        <List aria-label={t("checked")}>
          {checks.map((check) => (
            <CheckRow check={check} key={`${check.type}-${check.title}`} />
          ))}
        </List>
      ) : null}
      <div className="flex flex-wrap items-center gap-2">
        <Button
          disabled={disabledReason !== undefined}
          disabledReason={disabledReason}
          loading={placing}
          onClick={place}
          size="sm"
        >
          <MailIcon />
          {snapshot.mode === "compose"
            ? t("insertIntoDraft")
            : t("insertIntoReply")}
        </Button>
        {current?.type === "placed" ? (
          <span
            className="text-muted-foreground inline-flex items-center gap-1.5 text-xs"
            role="status"
          >
            <CheckIcon aria-hidden="true" className="size-3.5" />
            {placementLabel(current.value, t)}
          </span>
        ) : null}
      </div>
      {inBody !== null && !alreadyInBody ? (
        <p className="text-muted-foreground px-1 text-xs text-pretty">
          {t("earlierDraftInserted")}
        </p>
      ) : null}
      {current?.type === "unconfirmed" ? (
        <Notice
          role="alert"
          title={t("draftPlacementUnconfirmed")}
          tone="warning"
        />
      ) : null}
      {current?.type === "error" ? (
        <Notice role="alert" title={t("draftPlacementError")} tone="risk">
          {current.message}
        </Notice>
      ) : null}
    </div>
  );
};

const placementLabel = (value: ConfirmedPlacement, t: Translate): string => {
  if (value === "composeBody") {
    return t("insertedIntoDraft");
  }
  if (value === "replyForm") {
    return t("openedReplyDraft");
  }
  return t("copiedToClipboard");
};
