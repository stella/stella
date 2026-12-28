import { useId } from "react";
import type { ReactNode } from "react";

import { useTranslations } from "use-intl";

import { Button } from "@stll/ui/button";
import {
  Collapsible,
  CollapsiblePanel,
  CollapsibleTrigger,
} from "@stll/ui/collapsible";
import { DottedDetail } from "@stll/ui/dotted-detail";
import { ChevronRightIcon } from "@stll/ui/icons";
import { SettingsPanel } from "@stll/ui/settings";

/** The explanation and the value are separate controls. Closing a rule
 * keeps its draft mounted and reachable by find-in-page. */
export const AIFirmRule = ({
  title,
  detail,
  status,
  children,
  notice,
}: {
  title: string;
  detail: string;
  status: string;
  children: ReactNode;
  notice?: ReactNode;
}) => {
  const titleId = useId();
  const valueId = useId();
  return (
    <SettingsPanel inset="flush">
      <Collapsible>
        <div className="flex min-h-14 items-center justify-between gap-2 px-4 py-2 text-sm">
          <span id={titleId} className="min-w-0 font-medium">
            <DottedDetail title={title} detail={detail}>
              <span className="text-foreground font-medium">{title}</span>
            </DottedDetail>
          </span>
          <CollapsibleTrigger
            render={
              <Button
                variant="ghost"
                size="sm"
                className="group/rule -me-2.5 h-auto max-w-1/2 shrink-0 sm:h-auto"
              />
            }
            aria-labelledby={`${titleId} ${valueId}`}
          >
            <span className="text-muted-foreground flex min-w-0 items-center justify-end gap-1">
              <span
                id={valueId}
                className="min-w-0 text-end text-sm font-normal whitespace-normal"
              >
                {status}
              </span>
              <ChevronRightIcon
                aria-hidden="true"
                className="size-4 shrink-0 group-data-panel-open/rule:rotate-90 rtl:-scale-x-100"
              />
            </span>
          </CollapsibleTrigger>
        </div>
        {notice}
        <CollapsiblePanel>{children}</CollapsiblePanel>
      </Collapsible>
    </SettingsPanel>
  );
};

export const useRuleValue = () => {
  const t = useTranslations("knowledge.mcp");
  return (enabled: boolean) => (enabled ? t("on") : t("off"));
};
