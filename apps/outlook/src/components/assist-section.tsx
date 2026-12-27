import { useRef, useState } from "react";
import type { ReactNode } from "react";

import { OUTLOOK_AI_INTENT_MAX_CHARS } from "@stll/api-contract/outlook-ai";
import { Button } from "@stll/ui/components/button";
import { Textarea } from "@stll/ui/components/textarea";
import { ComposerFrame } from "@stll/ui/composer-frame";
import { DottedDetail } from "@stll/ui/dotted-detail";
import {
  AiActionIcon,
  ArrowUpIcon,
  PlusIcon,
  TextQuoteIcon,
} from "@stll/ui/icons";
import { List, ListItem, ListItemTitle } from "@stll/ui/list";
import { Menu, MenuItem, MenuPopup, MenuTrigger } from "@stll/ui/menu";

import { AssistTurnView } from "@/components/assist-turn";
import type { MatterView } from "@/components/filing-section";
import { RowMark } from "@/components/panel";
import type { Translate } from "@/components/panel";
import type { AssistKind, AssistTurn } from "@/hooks/assist-turns.logic";
import type { RunOnMessage } from "@/hooks/message-actions.logic";
import type { MailSnapshot } from "@/types";

type AssistSectionProps = {
  /** What stands above the conversation: the matter. */
  children: ReactNode;
  /** Only the full matter card already explains what questions can use. */
  answerSource: { view: MatterView; name: string } | null;
  isBusy: boolean;
  /** The pane still shows the former email: nothing here can be pressed. */
  isCatchingUp: boolean;
  onAsk: (args: {
    instruction: string;
    kind: AssistKind;
    /** Called once the request is on its way; not at all when refused. */
    onAsked: () => void;
    prompt: string;
  }) => Promise<void>;
  /** Says whether a draft's text, as it now reads, has been placed. */
  onPlacedChange: (turnId: string, isPlaced: boolean) => void;
  /** Sends a failed turn's request again. */
  onRetry: (turn: AssistTurn) => Promise<void>;
  runOnMessage: RunOnMessage;
  snapshot: MailSnapshot;
  t: Translate;
  turns: AssistTurn[];
};

/** What the model is asked for when the reader asks for a reply and no more.
 *  Never shown, so it is the same in every language of the pane. */
const REPLY_INSTRUCTION =
  "Write a reply that answers everything the email asks.";

/** What a screen reader hears when the newest request has been answered. */
const readyMessage = (turn: AssistTurn | undefined, t: Translate): string => {
  if (turn?.state.type !== "ready") {
    return "";
  }
  return turn.kind === "draft" ? t("draftReady") : t("answerReady");
};

/**
 * The pane's page and the box at its foot. Before the first question the page
 * offers what to ask for; from then on it holds the conversation, the newest
 * last, next to the box.
 */
export const AssistSection = ({
  children,
  answerSource,
  isBusy,
  isCatchingUp,
  onAsk,
  onPlacedChange,
  onRetry,
  runOnMessage,
  snapshot,
  t,
  turns,
}: AssistSectionProps) => {
  const [text, setText] = useState("");
  const box = useRef<HTMLTextAreaElement>(null);
  const answerContext = (() => {
    if (answerSource === null) {
      return t("answersUseEmail");
    }
    return answerSource.view === "card"
      ? t("answersNoticeTitle")
      : t("answersUse");
  })();
  const typed = text.trim();
  const canSummarize = snapshot.bodyText.trim().length > 0;
  const isReply = snapshot.draftKind === "reply";
  const draftLabel = isReply ? t("draftReply") : t("draftEmail");

  // The first request replaces the row that was pressed with the conversation;
  // the box is where it goes on.
  const takeKeyboard = () => {
    if (turns.length === 0 && document.hasFocus()) {
      box.current?.focus({ preventScroll: true });
    }
  };

  const submit = async (kind: AssistKind) => {
    if (isCatchingUp) {
      return;
    }
    if (kind === "summary") {
      await onAsk({
        instruction: "",
        kind,
        onAsked: takeKeyboard,
        prompt: t("summarize"),
      });
      return;
    }
    if (kind === "answer" && typed.length === 0) {
      return;
    }
    const draftIntent = isReply ? REPLY_INSTRUCTION : t("draftEmailIntent");
    await onAsk({
      instruction: typed || (kind === "draft" ? draftIntent : ""),
      kind,
      // What was not asked stays in the box, and so does what was typed since.
      onAsked: () => {
        setText((current) => (current === text ? "" : current));
        takeKeyboard();
      },
      prompt: typed || (kind === "draft" ? draftLabel : ""),
    });
  };

  const draftStarter = {
    icon: AiActionIcon,
    kind: "draft",
    label: draftLabel,
  } as const;
  const starters = canSummarize
    ? ([
        { icon: TextQuoteIcon, kind: "summary", label: t("summarize") },
        draftStarter,
      ] as const)
    : ([draftStarter] as const);

  return (
    <>
      <section
        aria-label={snapshot.subject || t("subjectFallback")}
        className="flex flex-1 flex-col gap-5 px-3 pt-4 pb-6"
      >
        {children}
        <p className="sr-only" role="status">
          {readyMessage(turns.at(-1), t)}
        </p>
        {turns.length === 0 ? (
          <List>
            {starters.map(({ icon: Icon, kind, label }) => (
              <ListItem
                className="px-3"
                key={kind}
                render={
                  <Button
                    disabled={isCatchingUp}
                    disabledReason={t("loading")}
                    onClick={() => {
                      void submit(kind);
                    }}
                    variant="plain"
                  />
                }
              >
                <RowMark>
                  <Icon className="size-4" />
                </RowMark>
                <ListItemTitle>{label}</ListItemTitle>
              </ListItem>
            ))}
          </List>
        ) : (
          <div aria-busy={isBusy} className="flex flex-col gap-6">
            {turns.map((turn) => (
              <AssistTurnView
                isCatchingUp={isCatchingUp}
                isNewest={turn === turns.at(-1)}
                key={turn.id}
                onPlacedChange={(isPlaced) => onPlacedChange(turn.id, isPlaced)}
                onRetry={() => {
                  void onRetry(turn);
                }}
                runOnMessage={runOnMessage}
                snapshot={snapshot}
                t={t}
                turn={turn}
              />
            ))}
          </div>
        )}
      </section>
      <footer className="bg-background sticky bottom-0 z-10 flex flex-col gap-2 border-t p-3">
        <ComposerFrame
          empty={text === ""}
          leading={
            turns.length === 0 ? undefined : (
              <Menu>
                <MenuTrigger
                  render={
                    <Button
                      aria-label={t("addToQuestion")}
                      disabled={isCatchingUp}
                      disabledReason={t("loading")}
                      size="icon-round"
                      variant="ghost"
                    />
                  }
                >
                  <PlusIcon />
                </MenuTrigger>
                <MenuPopup align="start" side="top">
                  {starters.map(({ icon: Icon, kind, label }) => (
                    <MenuItem
                      key={kind}
                      onClick={() => {
                        void submit(kind);
                      }}
                    >
                      <Icon />
                      {label}
                    </MenuItem>
                  ))}
                </MenuPopup>
              </Menu>
            )
          }
          ring="focus"
          stature="compact"
          text={
            <Textarea
              appearance="composer"
              aria-label={t("askLabel")}
              maxLength={OUTLOOK_AI_INTENT_MAX_CHARS}
              onChange={(event) => setText(event.currentTarget.value)}
              onKeyDown={(event) => {
                if (
                  event.key === "Enter" &&
                  !event.shiftKey &&
                  !event.nativeEvent.isComposing
                ) {
                  event.preventDefault();
                  void submit("answer");
                }
              }}
              placeholder={t("askLabel")}
              // What is typed now would go with the former email.
              readOnly={isCatchingUp}
              ref={box}
              rows={1}
              value={text}
            />
          }
          trailing={
            <>
              {typed === "" ? null : (
                <Button
                  disabled={isCatchingUp}
                  disabledReason={t("loading")}
                  onClick={() => {
                    void submit("draft");
                  }}
                  size="xs"
                  variant="ghost"
                >
                  <AiActionIcon />
                  {draftLabel}
                </Button>
              )}
              <Button
                aria-label={t("ask")}
                disabled={isCatchingUp || typed === ""}
                disabledReason={
                  isCatchingUp ? t("loading") : t("enterQuestion")
                }
                onClick={() => {
                  void submit("answer");
                }}
                size="icon-round"
                variant="composer"
              >
                <ArrowUpIcon />
              </Button>
            </>
          }
        />
        <p className="text-muted-foreground px-1 text-xs">
          <DottedDetail
            detail={
              answerSource !== null
                ? t("answersNotice")
                : t("answersNoticeEmail")
            }
            title={t("answersNoticeTitle")}
          >
            {answerSource?.view === "picker" ? (
              <bdi className="block font-medium wrap-anywhere">
                {answerSource.name}
              </bdi>
            ) : null}
            {answerContext}
          </DottedDetail>
        </p>
      </footer>
    </>
  );
};
