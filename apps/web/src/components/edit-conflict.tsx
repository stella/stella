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
  note,
  hideKeep = false,
  keepLabel,
  onCopy,
  empty,
}: {
  title: string;
  text: string;
  onKeep: (event: SyntheticEvent<HTMLElement>) => void;
  onTake: () => void;
  busy?: boolean;
  canKeep?: boolean;
  note?: string | undefined;
  hideKeep?: boolean;
  keepLabel?: string | undefined;
  onCopy?: ((event: SyntheticEvent<HTMLElement>) => void) | undefined;
  empty?: boolean;
}) => {
  const t = useTranslations();
  const [expanded, setExpanded] = useState(false);
  const reason = empty ? t("common.required") : t("common.saving");
  let boundary = text.length > PREVIEW_LENGTH ? PREVIEW_LENGTH : 0;
  while (boundary > 0 && !/\s/u.test(text.charAt(boundary))) {
    boundary -= 1;
  }
  const long = boundary > 0;
  const preview = long ? text.slice(0, boundary).trimEnd() : text;
  const isolated =
    preview.lastIndexOf("\u2068") > preview.lastIndexOf("\u2069");
  const short = isolated ? `${preview}\u2069` : preview;
  const actionClass =
    "h-auto min-h-8 max-w-full wrap-anywhere whitespace-normal";
  return (
    <div
      role="alert"
      className="my-3 min-w-0 space-y-2 rounded-lg border p-3 text-sm"
    >
      <p className="font-medium">{title}</p>
      <p className="text-muted-foreground">
        {t("clauses.saveConflictDescription")}
      </p>
      {text !== "" && (
        <>
          {" "}
          <p className="text-muted-foreground text-xs font-medium">
            {t("clauses.theirText")}
          </p>
          <ScrollArea className="max-h-48" axis="vertical">
            <blockquote
              dir="auto"
              className="border-s-2 ps-3 wrap-anywhere whitespace-pre-wrap"
            >
              {long && !expanded ? `${short}…` : text}
            </blockquote>
          </ScrollArea>
        </>
      )}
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
      {note && <p className="font-medium">{note}</p>}
      <div className="flex flex-wrap justify-end gap-2">
        <Button
          type="button"
          size="sm"
          className={actionClass}
          disabled={busy}
          disabledReason={t("common.saving")}
          onClick={onTake}
          variant="outline"
        >
          {t("clauses.takeTheirs")}
        </Button>
        {!hideKeep && (
          <Button
            type="button"
            className={actionClass}
            size="sm"
            disabled={busy || !canKeep || Boolean(empty)}
            disabledReason={canKeep ? reason : t("errors.api.forbidden")}
            variant={keepLabel ? "outline" : "default"}
            onClick={onKeep}
          >
            {keepLabel ?? t("clauses.keepMyText")}
          </Button>
        )}
        {onCopy && (
          <Button
            type="button"
            className={actionClass}
            size="sm"
            onClick={onCopy}
            disabled={busy || Boolean(empty)}
            disabledReason={reason}
          >
            {t("clauses.savePrivateComment")}
          </Button>
        )}
      </div>
    </div>
  );
};
