import type { ComponentProps, ReactNode } from "react";

import { panic } from "better-result";
import { useTranslations } from "use-intl";
import * as v from "valibot";

import {
  spawnSubagentsInputSchema,
  spawnSubagentsOutputSchema,
  startEffortOf,
  SUBAGENT_ACTION,
  SUBAGENT_RESULT_STATUS,
} from "@stll/api-contract/spawn-subagents";
import {
  Accordion,
  AccordionItem,
  AccordionPanel,
  AccordionTrigger,
} from "@stll/ui/accordion";
import { CheckIcon, CircleDashedIcon, SplitIcon } from "@stll/ui/icons";
import { Loader } from "@stll/ui/loader";
import { StatusMark } from "@stll/ui/status-mark";
import { TruncatedText } from "@stll/ui/truncated-text";

import { MessageResponse } from "@/components/ai-elements/message";
import type { RegisteredChatUIToolCallPart } from "@/components/chat/chat-ui-tools-types";
import {
  getSpawnSubagentsCallStatus,
  keySpawnSubagents,
  maskSubagentIdentifiers,
  SPAWN_SUBAGENTS_CALL_STATUS,
  SUBAGENT_EFFORT_LABEL_KEY,
  subagentPromptText,
  subagentQuestionText,
  subagentTitleRuns,
} from "@/components/chat/spawn-subagents-card.logic";
import type {
  SpawnSubagentsCallStatus,
  SubagentsTurnStatus,
} from "@/components/chat/spawn-subagents-card.logic";
import { useFormatter } from "@/i18n/formatting-context";

type SpawnSubagentsPart = Omit<
  Extract<RegisteredChatUIToolCallPart, { name: "spawn_subagents" }>,
  "input" | "output"
> & { input?: unknown; output?: unknown };

type SpawnSubagentsInput = v.InferOutput<typeof spawnSubagentsInputSchema>;
type SpawnSubagentsOutput = v.InferOutput<typeof spawnSubagentsOutputSchema>;

type SpawnSubagentsCardProps = {
  part: SpawnSubagentsPart;
  streamdownComponents: ComponentProps<typeof MessageResponse>["components"];
  turnStatus: SubagentsTurnStatus;
};

export const SpawnSubagentsCard = ({
  part,
  streamdownComponents,
  turnStatus,
}: SpawnSubagentsCardProps) => {
  const t = useTranslations();
  const format = useFormatter();

  // Persisted calls can predate the current schema; types are no parse proof.
  const parsedInput = v.safeParse(
    spawnSubagentsInputSchema,
    part.state === "input-streaming" ? undefined : part.input,
  );
  const parsedOutput = v.safeParse(
    spawnSubagentsOutputSchema,
    part.state === "complete" ? part.output : undefined,
  );
  const input = parsedInput.success ? parsedInput.output : null;
  const output = parsedOutput.success ? parsedOutput.output : null;
  const callStatus = getSpawnSubagentsCallStatus({ ...part, turnStatus });

  if (!input) {
    return (
      <SubagentsCardShell>
        <SubagentsCardHeader
          sizeLabel={
            output === null ? null : format.number(output.results.length)
          }
          status={<SubagentsCallStatusIndicator status={callStatus} />}
          title={t("chat.tool.spawn_subagents")}
        />
      </SubagentsCardShell>
    );
  }

  return (
    <SubagentsCardShell>
      <SubagentsCardHeader
        sizeLabel={format.number(input.subagents.length)}
        status={<SubagentsCallStatusIndicator status={callStatus} />}
        title={t("chat.tool.spawn_subagents")}
      />

      <SpawnSubagentsSubtaskList
        callStatus={callStatus}
        results={output?.results ?? undefined}
        subagents={input.subagents}
        streamdownComponents={streamdownComponents}
      />
    </SubagentsCardShell>
  );
};

/**
 * The card every delegation shows as: stella's own subagents here, and a
 * coding agent's subagent on the member's computer
 * (`LocalRunSubagentCard`).
 */
export const SubagentsCardShell = ({ children }: { children: ReactNode }) => (
  <div className="border-border bg-muted-subtle my-1 rounded-lg border text-sm">
    {children}
  </div>
);

type SubagentsCardHeaderProps = {
  title: string;
  /** What follows the title on its line, such as what was delegated. */
  detail?: ReactNode;
  /** How much was delegated, formatted for the locale; `null` when unknown. */
  sizeLabel: string | null;
  /** The call's one status, at the line's end. */
  status: ReactNode;
};

export const SubagentsCardHeader = ({
  sizeLabel,
  detail,
  status,
  title,
}: SubagentsCardHeaderProps) => (
  <div className="flex min-w-0 flex-1 items-center gap-2 px-3 py-2">
    <SplitIcon
      aria-hidden="true"
      className="text-muted-foreground size-4 shrink-0"
    />
    <span className="shrink-0 font-medium">{title}</span>
    {detail}
    {sizeLabel !== null && (
      <span className="text-muted-foreground shrink-0 text-xs tabular-nums">
        {sizeLabel}
      </span>
    )}
    {status}
  </div>
);

type SpawnSubagentsSubtaskListProps = {
  subagents: SpawnSubagentsInput["subagents"];
  results?: SpawnSubagentsOutput["results"] | undefined;
  /**
   * Status of the whole call. A subtask without a result shows a spinner only
   * while the call runs; after the call settled it shows a neutral marker,
   * since that subagent is no longer working.
   */
  callStatus: SpawnSubagentsCallStatus;
  streamdownComponents: SpawnSubagentsCardProps["streamdownComponents"];
};

const SpawnSubagentsSubtaskList = ({
  callStatus,
  subagents,
  results,
  streamdownComponents,
}: SpawnSubagentsSubtaskListProps) => {
  const t = useTranslations();
  const keyedSubagents = keySpawnSubagents(subagents);

  return (
    <ul className="border-border-subtle border-t px-3">
      {keyedSubagents.map(({ index, key, subagent }) => {
        const result = results?.find((entry) => entry.index === index);
        return (
          <li key={key}>
            {/* Each result streams rendered Markdown; it mounts only when its
                row is opened, not for every collapsed row of the card. */}
            <Accordion hiddenUntilFound={false}>
              <AccordionItem value="result">
                <AccordionTrigger>
                  <span className="flex min-w-0 flex-1 items-center justify-between gap-2">
                    <TruncatedText
                      className="text-sm"
                      lines={2}
                      render={<bdi />}
                    >
                      {subagentTitleRuns(
                        maskSubagentIdentifiers(subagent.title),
                      ).map((run) => {
                        switch (run.type) {
                          case "citation":
                            return (
                              <bdi dir="ltr" key={run.start}>
                                {run.text}
                              </bdi>
                            );
                          case "text":
                            return run.text;
                          default:
                            run.type satisfies never;
                            return panic(
                              `Unhandled title run: ${String(run.type)}`,
                            );
                        }
                      })}
                    </TruncatedText>
                    <span className="flex shrink-0 items-center gap-1">
                      <SubtaskLabel subagent={subagent} />
                      <SubtaskStatus
                        callStatus={callStatus}
                        status={result?.status}
                      />
                    </span>
                  </span>
                </AccordionTrigger>
                <AccordionPanel>
                  <div className="space-y-2">
                    {result !== undefined && (
                      <SubtaskResult
                        result={result}
                        streamdownComponents={streamdownComponents}
                      />
                    )}
                    <Accordion hiddenUntilFound={false}>
                      <AccordionItem value="prompt">
                        <AccordionTrigger>
                          {t("chat.toolCall.input")}
                        </AccordionTrigger>
                        <AccordionPanel>
                          {subagent.action !== SUBAGENT_ACTION.continue &&
                            subagent.model && (
                              <bdi className="text-muted-foreground text-2xs">
                                {subagent.model}
                              </bdi>
                            )}
                          <pre
                            className="text-xs wrap-break-word whitespace-pre-wrap"
                            dir="auto"
                          >
                            {maskSubagentIdentifiers(
                              subagentPromptText(subagent),
                            )}
                          </pre>
                        </AccordionPanel>
                      </AccordionItem>
                    </Accordion>
                  </div>
                </AccordionPanel>
              </AccordionItem>
            </Accordion>
          </li>
        );
      })}
    </ul>
  );
};

type SubtaskLabelProps = {
  subagent: SpawnSubagentsInput["subagents"][number];
};

/** How much a started subagent works, or that it continues an earlier run. */
const SubtaskLabel = ({ subagent }: SubtaskLabelProps) => {
  const t = useTranslations();
  const label = (() => {
    switch (subagent.action) {
      case undefined:
      case SUBAGENT_ACTION.start:
        return t(SUBAGENT_EFFORT_LABEL_KEY[startEffortOf(subagent)]);
      case SUBAGENT_ACTION.continue:
        return t("chat.subagentTask.continued");
      default:
        subagent satisfies never;
        return panic(`Unhandled subagent action: ${String(subagent)}`);
    }
  })();
  return (
    <span className="text-muted-foreground text-2xs rounded-sm px-1.5 py-0.5">
      {label}
    </span>
  );
};

type SubtaskResultProps = {
  result: SpawnSubagentsOutput["results"][number];
  streamdownComponents: SpawnSubagentsCardProps["streamdownComponents"];
};

/** What a subagent returned: its answer, its question, or why it stopped. */
const SubtaskResult = ({
  result,
  streamdownComponents,
}: SubtaskResultProps) => {
  const t = useTranslations();
  switch (result.status) {
    case SUBAGENT_RESULT_STATUS.completed:
      return result.result ? (
        <MessageResponse
          {...(streamdownComponents === undefined
            ? {}
            : { components: streamdownComponents })}
          className="text-sm"
        >
          {result.result}
        </MessageResponse>
      ) : null;
    case SUBAGENT_RESULT_STATUS.needsInput:
      return (
        <div className="space-y-1">
          <p className="text-muted-foreground text-xs font-medium">
            {t("chat.subagentTask.question")}
          </p>
          <p className="text-xs whitespace-pre-wrap" dir="auto">
            {subagentQuestionText(result.question)}
          </p>
        </div>
      );
    case SUBAGENT_RESULT_STATUS.budgetExhausted:
      return (
        <p
          className="text-muted-foreground text-xs whitespace-pre-wrap"
          dir="auto"
        >
          {maskSubagentIdentifiers(result.error)}
        </p>
      );
    case SUBAGENT_RESULT_STATUS.failed:
      return result.error ? (
        <p className="text-destructive text-xs whitespace-pre-wrap" dir="auto">
          {maskSubagentIdentifiers(result.error)}
        </p>
      ) : null;
    default:
      result satisfies never;
      return panic(`Unhandled subagent result: ${String(result)}`);
  }
};

type SubtaskStatusProps = {
  callStatus: SpawnSubagentsCallStatus;
  status: SpawnSubagentsOutput["results"][number]["status"] | undefined;
};

const SubtaskStatus = ({ callStatus, status }: SubtaskStatusProps) => {
  const t = useTranslations();

  switch (status) {
    case SUBAGENT_RESULT_STATUS.completed:
      return (
        <span className="bg-muted-subtle text-muted-foreground text-2xs flex shrink-0 items-center gap-1 rounded-sm px-1.5 py-0.5 font-medium">
          <CheckIcon aria-hidden="true" className="size-3" />
          {t("common.done")}
        </span>
      );
    case SUBAGENT_RESULT_STATUS.needsInput:
      return (
        <span className="bg-muted-subtle text-foreground text-2xs flex shrink-0 items-center gap-1 rounded-sm px-1.5 py-0.5 font-medium">
          {t("chat.subagentTask.status.needsInput")}
        </span>
      );
    case SUBAGENT_RESULT_STATUS.budgetExhausted:
      return (
        <span className="bg-muted-subtle text-muted-foreground text-2xs flex shrink-0 items-center gap-1 rounded-sm px-1.5 py-0.5 font-medium">
          {t("chat.subagentTask.status.budgetExhausted")}
        </span>
      );
    case SUBAGENT_RESULT_STATUS.failed:
      return (
        <span className="bg-destructive/10 text-destructive border-destructive/60 text-2xs flex shrink-0 items-center gap-1 rounded-sm border px-1.5 py-0.5 font-medium">
          {t("common.failed")}
        </span>
      );
    case undefined:
      break;
    default:
      status satisfies never;
      return panic(`Unhandled subagent result status: ${String(status)}`);
  }

  if (callStatus !== SPAWN_SUBAGENTS_CALL_STATUS.running) {
    return (
      <span className="bg-muted-subtle text-muted-foreground text-2xs flex shrink-0 items-center gap-1 rounded-sm px-1.5 py-0.5 font-medium">
        <CircleDashedIcon className="size-3" />
      </span>
    );
  }

  return (
    <span className="bg-muted-subtle text-muted-foreground text-2xs flex shrink-0 items-center gap-1 rounded-sm px-1.5 py-0.5 font-medium">
      <Loader className="size-3" size="sm" variant="decorative" />
      {t("tasks.statusValues.in_progress")}
    </span>
  );
};

type CallStatusIndicatorProps = {
  status: SpawnSubagentsCallStatus;
};

export const SubagentsCallStatusIndicator = ({
  status,
}: CallStatusIndicatorProps) => {
  const t = useTranslations();

  switch (status) {
    case SPAWN_SUBAGENTS_CALL_STATUS.running:
      return (
        <Loader
          className="ms-auto size-3.5 shrink-0"
          label={t("tasks.statusValues.in_progress")}
          size="sm"
        />
      );
    // The mark a tool row draws for a call without an outcome.
    case SPAWN_SUBAGENTS_CALL_STATUS.unfollowed:
      return (
        <span className="text-muted-foreground ms-auto flex shrink-0">
          <StatusMark className="size-3.5" status="pending" />
        </span>
      );
    case SPAWN_SUBAGENTS_CALL_STATUS.failed:
      return (
        <span className="bg-destructive/10 text-destructive border-destructive/60 text-2xs ms-auto flex shrink-0 items-center gap-1 rounded-sm border px-1.5 py-0.5 font-medium">
          {t("common.failed")}
        </span>
      );
    case SPAWN_SUBAGENTS_CALL_STATUS.awaitingApproval:
      return (
        <CircleDashedIcon className="text-muted-foreground ms-auto size-3.5 shrink-0" />
      );
    // Delegation never asks for approval, so the approval states (awaiting,
    // declined) only exist to keep the map total over the SDK's call states.
    case SPAWN_SUBAGENTS_CALL_STATUS.declined:
    case SPAWN_SUBAGENTS_CALL_STATUS.done:
      return null;
    default:
      status satisfies never;
      return panic(`Unhandled spawn_subagents call status: ${String(status)}`);
  }
};
