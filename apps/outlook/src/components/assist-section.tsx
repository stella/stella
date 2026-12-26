import { useState } from "react";

import { OUTLOOK_AI_INTENT_MAX_CHARS } from "@stll/api-contract/outlook-ai";
import { Button } from "@stll/ui/components/button";
import { Textarea } from "@stll/ui/components/textarea";
import { ComposerFrame } from "@stll/ui/composer-frame";
import { AiActionIcon, ArrowUpIcon, InfoIcon } from "@stll/ui/icons";
import {
  Popover,
  PopoverDescription,
  PopoverPanel,
  PopoverTitle,
  PopoverTrigger,
} from "@stll/ui/popover";

import { AssistTurnView } from "@/components/assist-turn";
import { Panel } from "@/components/panel";
import type { Translate } from "@/components/panel";
import type { AssistKind, AssistTurn } from "@/hooks/assist-turns.logic";
import type { MailSnapshot, WorkspaceSummary } from "@/types";

type AssistSectionProps = {
  isBusy: boolean;
  /** The matter whose documents answers draw on, when there is one. */
  matter: WorkspaceSummary | null;
  onAsk: (args: {
    instruction: string;
    kind: AssistKind;
    prompt: string;
  }) => Promise<"asked" | "refused">;
  /** Whether the email in view is still the selected one; asked before a
   *  draft goes into Outlook. */
  confirmSelected: () => Promise<boolean>;
  /** Sends a failed turn's request again. */
  onRetry: (turnId: string) => Promise<void>;
  snapshot: MailSnapshot;
  t: Translate;
  turns: AssistTurn[];
};

/**
 * One box for everything the assistant does with the email: ask a question,
 * or say what the reply should say and draft it. Quick actions cover the
 * common asks; results stack underneath, newest first.
 */
export const AssistSection = ({
  confirmSelected,
  isBusy,
  matter,
  onAsk,
  onRetry,
  snapshot,
  t,
  turns,
}: AssistSectionProps) => {
  const [text, setText] = useState("");
  const typed = text.trim();
  const hasBody = snapshot.bodyText.trim().length > 0;

  const submit = async (kind: AssistKind) => {
    if (kind === "summary") {
      await onAsk({ instruction: "", kind, prompt: t("summarize") });
      return;
    }
    if (kind === "answer" && typed.length === 0) {
      return;
    }
    const outcome = await onAsk(
      kind === "draft"
        ? {
            instruction: typed || t("draftDefaultIntent"),
            kind,
            prompt: typed || t("draftReply"),
          }
        : { instruction: typed, kind, prompt: typed },
    );
    // What was not asked stays in the box, and so does what was typed since.
    if (outcome === "asked") {
      setText((current) => (current === text ? "" : current));
    }
  };

  return (
    <Panel
      action={
        <Popover>
          <PopoverTrigger
            openOnHover
            render={
              <Button
                aria-label={t("aiDataNoticeLabel")}
                size="icon-xs"
                // The card carries the name as its title.
                tooltip=""
                variant="ghost"
              />
            }
          >
            <InfoIcon />
          </PopoverTrigger>
          <PopoverPanel
            align="end"
            className="w-72 max-w-(--available-width)"
            contentClassName="gap-1"
            padding="md"
          >
            <PopoverTitle size="sm">{t("aiDataNoticeLabel")}</PopoverTitle>
            <PopoverDescription className="text-pretty">
              {t("aiDataNotice")}
            </PopoverDescription>
          </PopoverPanel>
        </Popover>
      }
      title={t("assistTitle")}
    >
      <ComposerFrame
        leading={
          <>
            <Button
              disabled={!hasBody}
              disabledReason={t("noBodyToSummarize")}
              onClick={() => {
                void submit("summary");
              }}
              size="xs"
              variant="ghost"
            >
              {t("summarize")}
            </Button>
            <Button
              onClick={() => {
                void submit("draft");
              }}
              size="xs"
              variant="ghost"
            >
              <AiActionIcon />
              {t("draftReply")}
            </Button>
          </>
        }
        ring="focus"
        stature="large"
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
            placeholder={t("askPlaceholder")}
            rows={1}
            value={text}
          />
        }
        trailing={
          <Button
            aria-label={t("ask")}
            disabled={typed.length === 0}
            disabledReason={t("enterQuestion")}
            onClick={() => {
              void submit("answer");
            }}
            size="icon-round"
            variant="composer"
          >
            <ArrowUpIcon />
          </Button>
        }
      />
      <p className="text-muted-foreground text-2xs truncate px-1">
        {matter
          ? t.rich("groundedIn", {
              matter: (chunks) => (
                <bdi className="text-foreground">{chunks}</bdi>
              ),
              matterName: matter.name,
            })
          : t("groundedInEmailOnly")}
      </p>
      {turns.length > 0 ? (
        <div aria-busy={isBusy} className="flex flex-col gap-5 pt-2">
          {turns.map((turn) => (
            <AssistTurnView
              confirmSelected={confirmSelected}
              key={turn.id}
              onRetry={() => {
                void onRetry(turn.id);
              }}
              snapshot={snapshot}
              t={t}
              turn={turn}
            />
          ))}
        </div>
      ) : null}
    </Panel>
  );
};
