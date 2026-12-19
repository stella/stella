import type { ComponentProps } from "react";

import { panic } from "better-result";
import { useTranslations } from "use-intl";

import {
  CHAT_CONSULT_ERROR_CODE,
  CHAT_CONSULT_STATUS,
  CHAT_CONSULT_WORKER_STATUS,
  type ChatConsultActivityContent,
  type ChatConsultErrorCode,
  type ChatConsultStatus,
  type ChatConsultWorkerRecord,
} from "@stll/api-contract/chat-consult";
import {
  Accordion,
  AccordionItem,
  AccordionPanel,
  AccordionTrigger,
} from "@stll/ui/accordion";
import { CheckIcon, CircleDashedIcon } from "@stll/ui/icons";
import { Loader } from "@stll/ui/loader";
import { TruncatedText } from "@stll/ui/truncated-text";

import type { ProviderValue } from "@/components/ai-config-role-models.logic";
import { MessageResponse } from "@/components/ai-elements/message";
import { AIProviderIcon } from "@/components/ai-provider-icons";
import { useConsultDisclosure } from "@/components/chat/chat-consult-disclosure";
import {
  LOCAL_HARNESS_DISPLAY_NAME,
  LOCAL_HARNESS_PROVIDER,
} from "@/components/chat/chat-consult-picker.logic";
import {
  SubagentsCardHeader,
  SubagentsCardShell,
} from "@/components/chat/spawn-subagents-card";
import { useFormatter } from "@/i18n/formatting-context";
import type { TranslationKey } from "@/i18n/types";

const CONSULT_ERROR_LABEL_KEY = {
  [CHAT_CONSULT_ERROR_CODE.cancelled]: "chat.consult.error.cancelled",
  [CHAT_CONSULT_ERROR_CODE.timeout]: "chat.consult.error.timeout",
  [CHAT_CONSULT_ERROR_CODE.desktopUnavailable]:
    "chat.consult.error.desktopUnavailable",
  [CHAT_CONSULT_ERROR_CODE.desktopBusy]: "chat.consult.error.desktopBusy",
  [CHAT_CONSULT_ERROR_CODE.harnessLimited]: "chat.consult.error.desktopBusy",
  [CHAT_CONSULT_ERROR_CODE.unsupportedAttachment]:
    "chat.consult.error.unsupportedAttachment",
  [CHAT_CONSULT_ERROR_CODE.entitlementDenied]: "common.failed",
  [CHAT_CONSULT_ERROR_CODE.emptyResponse]: "common.failed",
  [CHAT_CONSULT_ERROR_CODE.providerError]: "common.failed",
} as const satisfies Record<ChatConsultErrorCode, TranslationKey>;

const PROVIDER_VALUES = {
  openai: "openai",
  anthropic: "anthropic",
  google: "google",
  mistral: "mistral",
  openrouter: "openrouter",
  bedrock: "bedrock",
  azure_foundry: "azure_foundry",
  openai_compatible: "openai_compatible",
} as const satisfies Record<ProviderValue, ProviderValue>;

const providerForWorker = (
  worker: ChatConsultWorkerRecord,
): ProviderValue | null => {
  if (worker.target.kind === "local") {
    return LOCAL_HARNESS_PROVIDER[worker.target.harness];
  }
  const provider =
    worker.status === CHAT_CONSULT_WORKER_STATUS.done
      ? (worker.actualProvider ?? worker.target.provider)
      : worker.target.provider;
  const match = Object.entries(PROVIDER_VALUES).find(
    ([key]) => key === provider,
  );
  return match?.[1] ?? null;
};

const labelForWorker = (worker: ChatConsultWorkerRecord): string => {
  const modelId =
    worker.status === CHAT_CONSULT_WORKER_STATUS.done
      ? worker.actualModelId
      : worker.target.modelId;
  if (worker.target.kind === "local") {
    return `${LOCAL_HARNESS_DISPLAY_NAME[worker.target.harness]} · ${modelId}`;
  }
  return modelId;
};

const ConsultOverallStatusIcon = ({
  status,
}: {
  status: ChatConsultStatus;
}) => {
  const t = useTranslations();
  switch (status) {
    case CHAT_CONSULT_STATUS.running:
    case CHAT_CONSULT_STATUS.synthesizing:
      return (
        <Loader
          className="ms-auto shrink-0"
          label={t("tasks.statusValues.in_progress")}
          size="sm"
        />
      );
    case CHAT_CONSULT_STATUS.completed:
      return (
        <CheckIcon
          aria-hidden="true"
          className="text-muted-foreground ms-auto size-4 shrink-0"
        />
      );
    case CHAT_CONSULT_STATUS.failed:
    case CHAT_CONSULT_STATUS.cancelled:
      return (
        <CircleDashedIcon
          aria-hidden="true"
          className="text-muted-foreground ms-auto size-4 shrink-0"
        />
      );
    default: {
      status satisfies never;
      return panic(`Unknown consult status: ${String(status)}`);
    }
  }
};

const formatConsultDuration = (
  durationMs: number,
  format: ReturnType<typeof useFormatter>,
): string => {
  const seconds = durationMs / 1000;
  if (seconds < 10) {
    return format.number(seconds, {
      style: "unit",
      unit: "second",
      unitDisplay: "narrow",
      minimumFractionDigits: 1,
      maximumFractionDigits: 1,
    });
  }
  const totalSeconds = Math.round(seconds);
  if (totalSeconds < 60) {
    return format.number(totalSeconds, {
      style: "unit",
      unit: "second",
      unitDisplay: "narrow",
    });
  }
  const minutes = Math.floor(totalSeconds / 60);
  const remSeconds = totalSeconds % 60;
  const formattedMinutes = format.number(minutes, {
    style: "unit",
    unit: "minute",
    unitDisplay: "narrow",
  });
  if (remSeconds === 0) {
    return formattedMinutes;
  }
  return `${formattedMinutes} ${format.number(remSeconds, {
    style: "unit",
    unit: "second",
    unitDisplay: "narrow",
  })}`;
};

const ConsultWorkerStatusIndicator = ({
  worker,
}: {
  worker: ChatConsultWorkerRecord;
}) => {
  const t = useTranslations();
  const format = useFormatter();
  switch (worker.status) {
    case CHAT_CONSULT_WORKER_STATUS.working:
      return (
        <span className="inline-flex shrink-0 items-center gap-1.5">
          {worker.attempt !== undefined && worker.attempt > 1 && (
            <span className="text-muted-foreground text-2xs tabular-nums">
              #{format.number(worker.attempt)}
            </span>
          )}
          <Loader
            className="shrink-0"
            label={t("tasks.statusValues.in_progress")}
            size="sm"
          />
        </span>
      );
    case CHAT_CONSULT_WORKER_STATUS.done:
      return (
        <span className="text-muted-foreground inline-flex shrink-0 items-center gap-1.5 text-xs">
          {worker.durationMs !== undefined && (
            <span className="tabular-nums">
              {formatConsultDuration(worker.durationMs, format)}
            </span>
          )}
          <CheckIcon
            aria-hidden="true"
            className="text-muted-foreground size-3.5 shrink-0"
          />
        </span>
      );
    case CHAT_CONSULT_WORKER_STATUS.error:
      return (
        <span className="text-muted-foreground inline-flex shrink-0 items-center gap-1.5 text-xs">
          {worker.durationMs !== undefined && (
            <span className="tabular-nums">
              {formatConsultDuration(worker.durationMs, format)}
            </span>
          )}
          <span>{t(CONSULT_ERROR_LABEL_KEY[worker.errorCode])}</span>
          <CircleDashedIcon aria-hidden="true" className="size-3.5 shrink-0" />
        </span>
      );
    default: {
      worker satisfies never;
      return panic(`Unknown consult worker status: ${String(worker)}`);
    }
  }
};

type ChatConsultCardProps = {
  consult: ChatConsultActivityContent;
  streamdownComponents?: ComponentProps<typeof MessageResponse>["components"];
};

export const ChatConsultCard = ({
  consult,
  streamdownComponents,
}: ChatConsultCardProps) => {
  const t = useTranslations();
  const format = useFormatter();
  const { openWorkerIds, setWorkerOpen } = useConsultDisclosure();

  return (
    <SubagentsCardShell>
      <SubagentsCardHeader
        sizeLabel={format.number(consult.workers.length)}
        status={<ConsultOverallStatusIcon status={consult.status} />}
        title={t("chat.consult.title")}
      />
      <ul className="border-border/50 border-t px-3">
        {consult.workers.map((worker) => {
          const provider = providerForWorker(worker);
          const hasExpandableBody =
            (worker.status === CHAT_CONSULT_WORKER_STATUS.working &&
              worker.preview !== undefined &&
              worker.preview.trim().length > 0) ||
            (worker.status === CHAT_CONSULT_WORKER_STATUS.done &&
              worker.answer.trim().length > 0) ||
            (worker.status === CHAT_CONSULT_WORKER_STATUS.error &&
              worker.message.trim().length > 0);
          return (
            <li key={worker.id}>
              <Accordion
                hiddenUntilFound={false}
                onValueChange={(value) => {
                  setWorkerOpen(worker.id, value.includes(worker.id));
                }}
                value={
                  hasExpandableBody && openWorkerIds.has(worker.id)
                    ? [worker.id]
                    : []
                }
              >
                <AccordionItem value={worker.id}>
                  <AccordionTrigger disabled={!hasExpandableBody}>
                    <span className="flex min-w-0 flex-1 items-center justify-between gap-2">
                      <span className="flex min-w-0 items-center gap-1.5">
                        {provider !== null && (
                          <AIProviderIcon
                            className="size-3.5 shrink-0"
                            provider={provider}
                          />
                        )}
                        <TruncatedText className="text-sm">
                          {labelForWorker(worker)}
                        </TruncatedText>
                        {worker.target.kind === "local" && (
                          <span className="bg-muted text-muted-foreground text-2xs shrink-0 rounded-sm px-1.5 py-0.5">
                            {t("chat.consult.localBadge")}
                          </span>
                        )}
                      </span>
                      <ConsultWorkerStatusIndicator worker={worker} />
                    </span>
                  </AccordionTrigger>
                  {hasExpandableBody && (
                    <AccordionPanel>
                      {worker.status === CHAT_CONSULT_WORKER_STATUS.working &&
                        worker.preview !== undefined &&
                        worker.preview.trim().length > 0 && (
                          <p
                            className="text-muted-foreground text-xs whitespace-pre-wrap"
                            dir="auto"
                          >
                            {worker.preview}
                          </p>
                        )}
                      {worker.status === CHAT_CONSULT_WORKER_STATUS.done &&
                        worker.answer.trim().length > 0 && (
                          <MessageResponse
                            {...(streamdownComponents === undefined
                              ? {}
                              : { components: streamdownComponents })}
                            className="text-sm"
                          >
                            {worker.answer}
                          </MessageResponse>
                        )}
                      {worker.status === CHAT_CONSULT_WORKER_STATUS.error &&
                        worker.message.trim().length > 0 && (
                          <p
                            className="text-muted-foreground text-xs whitespace-pre-wrap"
                            dir="auto"
                          >
                            {worker.message}
                          </p>
                        )}
                    </AccordionPanel>
                  )}
                </AccordionItem>
              </Accordion>
            </li>
          );
        })}
      </ul>
    </SubagentsCardShell>
  );
};
