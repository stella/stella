import type { ReactElement } from "react";

import { useTranslations } from "use-intl";

import { Button } from "@stll/ui/button";
import { CheckIcon, HistoryIcon } from "@stll/ui/icons";
import {
  Menu,
  MenuGroup,
  MenuGroupLabel,
  MenuItem,
  MenuPopup,
  MenuSeparator,
  MenuTrigger,
} from "@stll/ui/menu";
import { TruncatedText } from "@stll/ui/truncated-text";
import { cn } from "@stll/ui/utils";

import { useFormatter } from "@/i18n/formatting-context";

import type { SkillBodyReview } from "./use-skill-body-review";

type RevisionMenuProps = {
  review: Pick<
    SkillBodyReview,
    | "authorName"
    | "canManage"
    | "compare"
    | "compareRevisionId"
    | "restore"
    | "revisions"
    | "revisionsPending"
  >;
  /** What opens the history where its own button would repeat the page. */
  trigger?: ReactElement | undefined;
};

/**
 * The body's revision history. Picking a revision diffs the live text against
 * it; restoring writes that revision's text back over the live body and is
 * offered only to the people who may edit the skill directly.
 */
export const RevisionMenu = ({
  review: {
    authorName,
    canManage,
    compare,
    compareRevisionId: comparedRevisionId,
    restore,
    revisions,
    revisionsPending,
  },
  trigger,
}: RevisionMenuProps) => {
  const t = useTranslations();
  const format = useFormatter();

  return (
    <Menu>
      <MenuTrigger
        nativeButton
        render={
          trigger ?? (
            <Button
              size="xs"
              variant={comparedRevisionId ? "outline" : "ghost"}
            >
              <HistoryIcon className="size-3.5" />
              {t("common.history")}
            </Button>
          )
        }
      />
      <MenuPopup align="start" className="max-h-80 w-80">
        {trigger !== undefined && (
          <MenuGroup>
            <MenuGroupLabel>{t("common.history")}</MenuGroupLabel>
          </MenuGroup>
        )}
        {revisions.length === 0 ? (
          <p className="text-muted-foreground px-2 py-1.5 text-xs">
            {revisionsPending
              ? t("common.loading")
              : t("skillHistory.noRevisions")}
          </p>
        ) : (
          revisions.map((revision) => (
            <MenuItem
              key={revision.id}
              onClick={() => {
                compare(
                  revision.id === comparedRevisionId ? null : revision.id,
                );
              }}
            >
              <CheckIcon
                className={cn(
                  "size-3.5 shrink-0",
                  revision.id !== comparedRevisionId && "opacity-0",
                )}
              />
              <TruncatedText className="tabular-nums">
                {t("skillHistory.revisionLabel", {
                  author: authorName(revision.createdBy),
                  date: format.dateTime(new Date(revision.createdAt), {
                    day: "numeric",
                    hour: "2-digit",
                    minute: "2-digit",
                    month: "short",
                  }),
                  number: String(revision.revisionNumber),
                })}
              </TruncatedText>
            </MenuItem>
          ))
        )}
        {comparedRevisionId === null ? null : (
          <>
            <MenuSeparator />
            <MenuItem
              onClick={() => {
                compare(null);
              }}
            >
              {t("skillHistory.clearComparison")}
            </MenuItem>
            {canManage ? (
              <MenuItem
                onClick={() => {
                  restore(comparedRevisionId);
                }}
              >
                {t("skillHistory.restoreRevision")}
              </MenuItem>
            ) : null}
          </>
        )}
      </MenuPopup>
    </Menu>
  );
};
