import { useRef, useState } from "react";
import type { ReactElement, ReactNode } from "react";

import { OUTLOOK_AI_INTENT_MAX_CHARS } from "@stll/api-contract/outlook-ai";
import { Button } from "@stll/ui/components/button";
import { Textarea } from "@stll/ui/components/textarea";
import { ComposerFrame } from "@stll/ui/composer-frame";
import { DottedDetail } from "@stll/ui/dotted-detail";
import { useKeyedState } from "@stll/ui/effects";
import {
  AiActionIcon,
  ArrowUpIcon,
  PlusIcon,
  SkillIcon,
  TextQuoteIcon,
  XIcon,
} from "@stll/ui/icons";
import { List, ListItem, ListItemTitle } from "@stll/ui/list";
import { Menu, MenuItem, MenuPopup, MenuTrigger } from "@stll/ui/menu";
import { SkillMark } from "@stll/ui/skill-mark";
import { TruncatedTextFace } from "@stll/ui/truncated-text-face";

import { AssistTurnView } from "@/components/assist-turn";
import type { MatterView } from "@/components/filing-section";
import { RowMark } from "@/components/panel";
import type { Translate } from "@/components/panel";
import { SkillPicker } from "@/components/skill-picker";
import { typedSkillSlash, withoutSlash } from "@/components/skill-picker.logic";
import type {
  AssistKind,
  AssistSkill,
  AssistTurn,
} from "@/hooks/assist-turns.logic";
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
    skill: AssistSkill | null;
  }) => Promise<void>;
  /** Says whether a draft's text, as it now reads, has been placed. */
  onPlacedChange: (turnId: string, isPlaced: boolean) => void;
  /** Sends a failed turn's request again. */
  onRetry: (turn: AssistTurn) => Promise<void>;
  runOnMessage: RunOnMessage;
  snapshot: MailSnapshot;
  t: Translate;
  turns: AssistTurn[];
  /** The matter whose documents questions also draw on. */
  workspaceId: string | null;
};

/** What the model is asked for when the reader asks for a reply and no more.
 *  Never shown, so it is the same in every language of the pane. */
const REPLY_INSTRUCTION =
  "Write a reply that answers everything the email asks.";

/** The open list of skills; `slashAt` is where a typed "/" opened it. */
type SkillList = { slashAt: number | null };

/** What a screen reader hears when the newest request has been answered. */
const readyMessage = (turn: AssistTurn | undefined, t: Translate): string => {
  if (turn?.state.type !== "ready") {
    return "";
  }
  return turn.kind === "draft" ? t("draftReady") : t("answerReady");
};

const answerLabel = (
  source: AssistSectionProps["answerSource"],
  t: Translate,
): string => {
  if (source === null) {
    return t("answersUseEmail");
  }
  return source.view === "card" ? t("answersNoticeTitle") : t("answersUse");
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
  workspaceId,
}: AssistSectionProps) => {
  const [text, setText] = useState("");
  const [skillList, setSkillList] = useState<SkillList | null>(null);

  const box = useRef<HTMLTextAreaElement>(null);
  // Rereading a draft can change the suggested matter without a click.
  const [pickedSkill, setSkill] = useKeyedState<AssistSkill | null>(
    workspaceId,
    null,
  );
  const skill =
    pickedSkill?.chat.workspaceId === workspaceId ? pickedSkill : null;
  const typed = text.trim();
  const hasRequest = typed !== "" || skill !== null;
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
    if (isCatchingUp || skillList !== null) {
      return;
    }
    if (kind === "summary") {
      await onAsk({
        instruction: "",
        kind,
        onAsked: takeKeyboard,
        prompt: t("summarize"),
        skill: null,
      });
      return;
    }
    if (kind === "answer" && !hasRequest) {
      return;
    }
    const draftIntent = isReply ? REPLY_INSTRUCTION : t("draftEmailIntent");
    await onAsk({
      instruction: typed || (kind === "draft" ? draftIntent : ""),
      kind,
      // What was not asked stays in the box, and so does what was typed since.
      onAsked: () => {
        setText((current) => (current === text ? "" : current));
        setSkill((current) => (current === skill ? null : current));
        takeKeyboard();
      },
      prompt: typed || (kind === "draft" ? draftLabel : ""),
      skill,
    });
  };

  const openSkills = () => setSkillList({ slashAt: null });

  const eraseSlash = () => {
    const slashAt = skillList?.slashAt ?? null;
    if (slashAt !== null) {
      setText((current) => withoutSlash(current, slashAt));
    }
    setSkillList(null);
  };

  const starters = starterActions(canSummarize, draftLabel, t);
  const rowButton = (
    <Button
      disabled={isCatchingUp}
      disabledReason={t("loading")}
      variant="plain"
    />
  );
  const missingRequest =
    skillList !== null ? t("useSkill") : t("enterQuestion");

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
        {skillList !== null ? (
          <SkillPicker
            rowButton={rowButton}
            key={workspaceId}
            workspaceId={workspaceId}
            t={t}
            onClose={() => {
              setSkillList(null);
              box.current?.focus();
            }}
            onPick={(picked) => {
              eraseSlash();
              setSkill(picked);
              box.current?.focus();
            }}
            onSlashErased={
              skillList.slashAt === null
                ? null
                : () => {
                    eraseSlash();
                    box.current?.focus();
                  }
            }
          />
        ) : null}
        {skillList === null && turns.length === 0 ? (
          <StarterCard
            starters={starters}
            submit={submit}
            openSkills={openSkills}
            rowButton={rowButton}
            t={t}
          />
        ) : null}
        {/* Keep edited replies mounted while the list takes their place. */}
        {turns.length > 0 ? (
          <div
            aria-busy={isBusy}
            className={skillList === null ? "flex flex-col gap-6" : "hidden"}
          >
            {turns.map((turn) => (
              <AssistTurnView
                isCatchingUp={isCatchingUp}
                isNewest={turn === turns.at(-1)}
                key={turn.id}
                onPlacedChange={(isPlaced) => onPlacedChange(turn.id, isPlaced)}
                onRetry={
                  turn.skill && turn.skill.chat.workspaceId !== workspaceId
                    ? null
                    : () => {
                        void onRetry(turn);
                      }
                }
                runOnMessage={runOnMessage}
                snapshot={snapshot}
                t={t}
                turn={turn}
              />
            ))}
          </div>
        ) : null}
      </section>
      <footer className="bg-background sticky bottom-0 z-10 flex flex-col gap-2 border-t p-3">
        <div>
          <ComposerFrame
            empty={text === "" && skill === null}
            leading={
              turns.length === 0 || skillList !== null ? null : (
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
                    <MenuItem onClick={openSkills}>
                      <SkillIcon />
                      {t("skills")}
                    </MenuItem>
                  </MenuPopup>
                </Menu>
              )
            }
            ring="focus"
            stature="compact"
            text={
              <>
                {skill === null ? null : (
                  <PickedSkill
                    isCatchingUp={isCatchingUp}
                    onRemove={() => {
                      setSkill(null);
                      box.current?.focus();
                    }}
                    skill={skill}
                    t={t}
                  />
                )}
                <Textarea
                  appearance="composer"
                  aria-label={t("askLabel")}
                  maxLength={OUTLOOK_AI_INTENT_MAX_CHARS}
                  onChange={(event) => {
                    const { selectionStart, value } = event.currentTarget;
                    const slashAt = typedSkillSlash({
                      caret: selectionStart,
                      next: value,
                      previous: text,
                    });
                    setText(value);
                    if (slashAt !== null) {
                      setSkillList({ slashAt });
                    }
                  }}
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
                  readOnly={isCatchingUp || skillList !== null}
                  ref={box}
                  rows={1}
                  value={text}
                />
              </>
            }
            trailing={
              <>
                {hasRequest && turns.length > 0 && skillList === null ? (
                  <Button
                    className="gap-1.5"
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
                ) : null}
                <Button
                  aria-label={t("ask")}
                  disabled={isCatchingUp || skillList !== null || !hasRequest}
                  disabledReason={isCatchingUp ? t("loading") : missingRequest}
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
        </div>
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
            {answerLabel(answerSource, t)}
          </DottedDetail>
        </p>
      </footer>
    </>
  );
};

/** The skill the next request follows; a press takes it out again. */
const PickedSkill = ({
  isCatchingUp,
  onRemove,
  skill,
  t,
}: Pick<AssistSectionProps, "isCatchingUp" | "t"> & {
  onRemove: () => void;
  skill: AssistSkill;
}) => (
  <Button
    aria-label={t("removeSkill", { name: skill.name })}
    className="mb-1 max-w-full gap-1.5"
    disabled={isCatchingUp}
    disabledReason={t("loading")}
    onClick={onRemove}
    size="xs"
    variant="secondary"
  >
    <SkillMark icon={skill.icon} size={16} />
    <TruncatedTextFace>
      <bdi>{skill.name}</bdi>
    </TruncatedTextFace>
    <XIcon />
  </Button>
);

const starterActions = (
  canSummarize: boolean,
  draftLabel: string,
  t: Translate,
) => {
  const draftStarter = {
    icon: AiActionIcon,
    kind: "draft",
    label: draftLabel,
  } as const;
  return canSummarize
    ? ([
        { icon: TextQuoteIcon, kind: "summary", label: t("summarize") },
        draftStarter,
      ] as const)
    : ([draftStarter] as const);
};

const StarterCard = ({
  starters,
  submit,
  openSkills,
  rowButton,
  t,
}: Pick<AssistSectionProps, "t"> & {
  rowButton: ReactElement;
  starters: ReturnType<typeof starterActions>;
  submit: (kind: AssistKind) => Promise<void>;
  openSkills: () => void;
}) => (
  <List>
    {starters.map(({ icon: Icon, kind, label }) => (
      <ListItem
        className="px-3"
        key={kind}
        render={rowButton}
        onClick={() => {
          void submit(kind);
        }}
      >
        <RowMark>
          <Icon className="size-4" />
        </RowMark>
        <ListItemTitle>{label}</ListItemTitle>
      </ListItem>
    ))}
    <ListItem className="px-3" render={rowButton} onClick={openSkills}>
      <RowMark>
        <SkillMark icon="cap" size={20} />
      </RowMark>
      <ListItemTitle>{t("useSkill")}</ListItemTitle>
    </ListItem>
  </List>
);
