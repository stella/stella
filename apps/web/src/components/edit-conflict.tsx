import type { SyntheticEvent } from "react";
import { useState } from "react";

import { useTranslations } from "use-intl";

import { Button } from "@stll/ui/button";
import { ScrollArea } from "@stll/ui/scroll-area";

const PREVIEW_LENGTH = 180;

export const EditConflict = ({
  title,
  text,
  onKeep,
  onTake,
  busy = false,
  canKeep = true,
  empty,
}: {
  title: string;
  text: string;
  onKeep: (event: SyntheticEvent<HTMLElement>) => void;
  onTake: () => void;
  busy?: boolean;
  canKeep?: boolean;
  empty?: boolean;
}) => {
  const t = useTranslations();
  const [expanded, setExpanded] = useState(false);
  const reason = empty ? t("common.required") : t("common.saving");
  const boundary = text.slice(0, PREVIEW_LENGTH + 1).search(/\s+\S*$/u);
  const long = text.length > PREVIEW_LENGTH && boundary > 0;
  const preview = long ? text.slice(0, boundary) : text;
  return (
    <div
      role="alert"
      className="my-3 min-w-0 space-y-2 rounded-lg border p-3 text-sm"
    >
      <p className="font-medium">{title}</p>
      <p className="text-muted-foreground">
        {t("clauses.saveConflictDescription")}
      </p>
      <p className="text-muted-foreground text-xs font-medium">
        {t("clauses.theirText")}
      </p>
      <ScrollArea className="max-h-48" axis="vertical">
        <blockquote
          dir="auto"
          className="border-s-2 ps-3 wrap-anywhere whitespace-pre-wrap"
        >
          {long && !expanded ? `${preview}…` : text}
        </blockquote>
      </ScrollArea>
      {long && (
        <Button
          type="button"
          size="xs"
          variant="ghost"
          aria-expanded={expanded}
          onClick={() => setExpanded(!expanded)}
        >
          {expanded ? t("common.showLess") : t("common.showMore")}
        </Button>
      )}
      <div className="flex flex-wrap justify-end gap-2">
        <Button
          type="button"
          size="sm"
          disabled={busy}
          disabledReason={t("common.saving")}
          onClick={onTake}
          variant="outline"
        >
          {t("clauses.takeTheirs")}
        </Button>
        <Button
          type="button"
          size="sm"
          disabled={busy || !canKeep || Boolean(empty)}
          disabledReason={canKeep ? reason : t("errors.api.forbidden")}
          onClick={onKeep}
        >
          {t("clauses.keepMyText")}
        </Button>
      </div>
    </div>
  );
};
