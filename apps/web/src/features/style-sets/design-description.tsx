import { panic } from "better-result";
import { useTranslations } from "use-intl";

import type { DesignOptions } from "@stll/api-contract/document-design";
import { cn } from "@stll/ui/utils";

import type { useDocumentDesigns } from "./document-design-queries";

export const DesignDescription = ({
  options,
  styles,
  catalog,
  compact = false,
}: {
  options: DesignOptions;
  styles: readonly { id: string; name: string }[];
  catalog: Pick<
    ReturnType<typeof useDocumentDesigns>,
    "configured" | "letterheads"
  >;
  compact?: boolean;
}) => {
  const t = useTranslations();
  const { stationery } = options;
  const style =
    options.styleSetId === null
      ? t("styleSets.stellaStyle")
      : styles.find(({ id }) => id === options.styleSetId)?.name;
  const letterhead = () => {
    switch (stationery.type) {
      case "organization":
        return catalog.configured ? t("common.letterhead.title") : undefined;
      case "none":
        return t("styleSets.compose.none");
      case "named":
        return catalog.letterheads.find(({ id }) => id === stationery.id)?.name;
      default:
        stationery satisfies never;
        return panic("Unknown stationery");
    }
  };
  const paper = letterhead();
  const parts = [style, paper];
  if (options.cover) {
    parts.push(t("styleSets.compose.cover"));
  }
  if (options.contents) {
    parts.push(t("styleSets.compose.contents"));
  }
  if (options.body === "outline") {
    parts.push(t("styleSets.compose.outline"));
  }
  if (options.body === "agreement") {
    parts.push(t("styleSets.compose.agreement"));
  }
  if (options.annex) {
    parts.push(t("styleSets.compose.annex"));
  }
  const text =
    style && paper ? parts.join(" · ") : t("styleSets.compose.missing");
  if (compact && style && paper) {
    return (
      <div className="text-muted-foreground text-xs wrap-anywhere">
        <div>
          {t.rich("styleSets.compose.styleLabel", {
            name: style,
            value: (name) => <bdi>{name}</bdi>,
          })}
        </div>
        <div>
          {t("common.letterhead.name")} · <bdi>{paper}</bdi>
        </div>
        {parts.length > 2 && <div>{parts.slice(2).join(" · ")}</div>}
      </div>
    );
  }
  return (
    <p
      className={cn(
        "text-muted-foreground wrap-anywhere",
        compact ? "text-xs" : "text-sm",
      )}
    >
      {text}
    </p>
  );
};
