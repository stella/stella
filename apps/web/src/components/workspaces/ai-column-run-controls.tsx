import { useTranslations } from "use-intl";

import { Button } from "@stll/ui/button";
import { PlayIcon } from "@stll/ui/icons";
import {
  Popover,
  PopoverClose,
  PopoverDescription,
  PopoverPanel,
  PopoverTrigger,
} from "@stll/ui/popover";
import { TruncatedText } from "@stll/ui/truncated-text";
import { cn } from "@stll/ui/utils";

import type {
  AiColumnRunReveal,
  aiColumnRunScope,
} from "@/components/workspaces/ai-column-run.logic";
import { CapabilityAction } from "@/lib/organization/feature-access/capability-actions";

// The Play sits in a table column header (`group/table-head`). Opacity, not
// display, hides it: the button keeps its slot, so the header name never
// reflows on hover, and it stays in the tab order, so focus reveals it. A
// coarse pointer has no hover, so touch keeps it on screen.
const RUN_REVEAL_CLASS = {
  pinned: "",
  "on-interaction":
    "opacity-0 transition-opacity duration-150 ease-out group-focus-within/table-head:opacity-100 group-hover/table-head:opacity-100 pointer-coarse:opacity-100",
} as const satisfies Record<AiColumnRunReveal, string>;

type AiColumnRunButtonProps = {
  scope: ReturnType<typeof aiColumnRunScope>;
  reveal: AiColumnRunReveal;
  disabledReason: string | undefined;
  onRun: () => void;
};

export const AiColumnRunButton = ({
  scope,
  reveal,
  disabledReason,
  onRun,
}: AiColumnRunButtonProps) => {
  const t = useTranslations();
  const label = t(
    scope.type === "selection"
      ? "aiColumns.runSelectedRows"
      : "aiColumns.runPageRows",
    { count: scope.count },
  );
  return (
    <span
      className={cn("flex shrink-0", RUN_REVEAL_CLASS[reveal])}
      data-run-reveal={reveal}
    >
      <CapabilityAction
        action={{ capability: "ai", actionKind: "workflow.start" }}
        surface="control"
      >
        {(capabilityProps) => (
          <Button
            aria-label={label}
            tooltip={label}
            disabled={disabledReason !== undefined}
            disabledReason={disabledReason}
            onClick={onRun}
            size="icon-xs"
            variant="ghost"
            {...capabilityProps}
          >
            <PlayIcon />
          </Button>
        )}
      </CapabilityAction>
    </span>
  );
};

type AiColumnSelectionActionProps = {
  columns: number;
  rows: number;
  disabled: boolean;
  onRun: () => void;
} & (
  | { placement?: "toolbar" }
  | { placement: "floating"; answers: number; replacesAnswers: boolean }
);

export const AiColumnSelectionAction = ({
  columns,
  rows,
  disabled,
  onRun,
  ...mode
}: AiColumnSelectionActionProps) => {
  const t = useTranslations();
  const rerun = mode.placement === "floating" && mode.replacesAnswers;
  const busy = mode.placement === "floating" && disabled;
  const runLabel = rerun
    ? t("aiColumns.rerunSelected")
    : t("aiColumns.selectedRun", { count: rows });
  const label = busy ? t("common.running") : runLabel;
  const estimate =
    mode.placement === "floating" && mode.answers !== columns * rows
      ? t("aiColumns.eligibleAnswers", { answers: mode.answers })
      : t("aiColumns.countSummary", { columns, rows, answers: columns * rows });
  const disabledReason =
    rows === 0 && !busy ? t("aiColumns.noRowsToRun") : t("aiColumns.waitToRun");
  const runButton = (
    <CapabilityAction
      action={{ capability: "ai", actionKind: "workflow.start" }}
      surface="control"
    >
      {(capabilityProps) => (
        <Button
          disabled={disabled}
          disabledReason={disabledReason}
          onClick={onRun}
          size="sm"
          tooltip={mode.placement === "floating" ? undefined : label}
          render={mode.placement === "floating" ? <PopoverClose /> : undefined}
          variant={mode.placement === "floating" ? "default" : "outline"}
          {...capabilityProps}
        >
          {mode.placement !== "floating" ? (
            <>
              <PlayIcon />
              <span className="@max-xl/selection:sr-only">{label}</span>
            </>
          ) : (
            label
          )}
        </Button>
      )}
    </CapabilityAction>
  );
  if (mode.placement !== "floating") {
    return (
      <>
        {runButton}
        <TruncatedText className="text-muted-foreground text-xs tabular-nums @max-xl/selection:sr-only">
          {estimate}
        </TruncatedText>
      </>
    );
  }
  return (
    <Popover>
      <CapabilityAction
        action={{ capability: "ai", actionKind: "workflow.start" }}
        surface="control"
      >
        {(capabilityProps) => (
          <Button
            render={<PopoverTrigger />}
            disabled={disabled}
            disabledReason={disabledReason}
            size="sm"
            variant="outline"
            tooltip={label}
            {...capabilityProps}
          >
            <PlayIcon />
            <span className="@max-xl/selection:sr-only">{label}</span>
          </Button>
        )}
      </CapabilityAction>
      <PopoverPanel side="top" align="end">
        <PopoverDescription>{estimate}</PopoverDescription>
        {rerun && <p className="text-sm">{t("aiColumns.replaceAnswers")}</p>}
        {runButton}
      </PopoverPanel>
    </Popover>
  );
};
