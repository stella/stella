import { useId } from "react";

import { useTranslations } from "use-intl";

import { Button } from "@stll/ui/button";
import { SquareMinusIcon } from "@stll/ui/icons";
import { PopoverTrigger } from "@stll/ui/popover";
import { TruncatedText } from "@stll/ui/truncated-text";
import { cn } from "@stll/ui/utils";
import { PropertyIcon } from "@stll/workspace-ui/property-icon";

import Tooltip from "@/components/tooltip";
import { resolveOptionColor } from "@/components/workspaces/property-utils";
import { HighlightedText } from "@/components/workspaces/table/find-highlight";
import type { PropertyOptionColor } from "@/lib/api-contract";
import type { WorkspaceProperty } from "@/lib/types";

const isPropertyValid = (property: WorkspaceProperty) => {
  // Only AI columns can be "invalid" (an empty prompt extracts nothing).
  // Manual and system-computed verdict columns have no prompt to warn about.
  if (property.tool.type !== "ai-model") {
    return true;
  }

  return property.tool.prompt.trim().length > 0;
};

type PropertyPopoverTriggerProps = {
  disabled: boolean;
  property: WorkspaceProperty;
  name: string;
};

export const PropertyPopoverTrigger = ({
  disabled,
  property,
  name,
}: PropertyPopoverTriggerProps) => {
  const t = useTranslations();
  const isValid = isPropertyValid(property);
  const modelLabelId = useId();

  return (
    <Tooltip
      align="start"
      content={
        isValid
          ? undefined
          : t("workspaces.properties.addPromptForBetterResults")
      }
      render={
        <PopoverTrigger
          render={
            <Button
              aria-describedby={
                property.tool.type === "ai-model" ? modelLabelId : undefined
              }
              aria-label={name}
              className="h-full w-full justify-start text-start"
              size="sm"
              variant="ghost"
            />
          }
          disabled={disabled}
        />
      }
    >
      <PropertyIcon
        className={cn(isValid ? "" : "text-warning")}
        type={property.content.type}
      />
      <TruncatedText
        className={cn(
          // The word "AI" follows the name instead of sitting apart from it.
          property.tool.type === "ai-model" ? "min-w-0" : "w-0 flex-1",
          (property.content.type === "int" ||
            property.content.type === "money") &&
            "ms-auto text-end",
        )}
      >
        <HighlightedText text={name} />
      </TruncatedText>
      {property.tool.type === "ai-model" && (
        // Said once, at the top of the column; each answer below shows the
        // page it was read from.
        <span
          className="text-muted-foreground text-2xs shrink-0 font-normal"
          id={modelLabelId}
        >
          {t("inbox.origin.model")}
        </span>
      )}
    </Tooltip>
  );
};

type SelectColorIconProps = {
  color: PropertyOptionColor | undefined;
  className?: string;
};

export const SelectColorIcon = ({ color, className }: SelectColorIconProps) => {
  if (!color) {
    return <SquareMinusIcon className={cn("size-4 shrink-0", className)} />;
  }

  return (
    <span
      className={cn("block size-4 shrink-0 rounded-sm", className)}
      style={{ backgroundColor: resolveOptionColor(color).color }}
    />
  );
};
