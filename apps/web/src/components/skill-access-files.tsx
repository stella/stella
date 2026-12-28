import { useState } from "react";

import { Link } from "@tanstack/react-router";
import { useTranslations } from "use-intl";

import { Button } from "@stll/ui/button";
import { List } from "@stll/ui/list";

import { SkillAccessRow } from "@/components/skill-access-row";
import { useFormatter } from "@/i18n/formatting-context";
import type { sharingOptions } from "@/lib/knowledge/skill-access";

type Review = Awaited<
  ReturnType<NonNullable<ReturnType<typeof sharingOptions>["queryFn"]>>
>;
type FileReview = Review["files"][number];

const ReviewRow = ({
  file,
  accepted,
  onAccept,
  onEdit,
}: {
  file: FileReview;
  accepted: boolean;
  onAccept: () => void;
  onEdit: (() => void) | string;
}) => {
  const t = useTranslations("knowledge.agentSkills.share");
  const labels = useTranslations();
  const [expanded, setExpanded] = useState(false);
  const format = useFormatter();
  const names: string[] = [];
  const details = file.findings;
  if (details) {
    if (details.comments) {
      names.push(t("comments", { count: details.comments }));
    }
    if (details.changes) {
      names.push(t("changes", { count: details.changes }));
    }
    if (details.notes) {
      names.push(t("notes", { count: details.notes }));
    }
    if (details.embedded) {
      names.push(t("embedded", { count: details.embedded }));
    }
    if (details.incomplete) {
      names.push(t("unchecked"));
    }
    for (const author of details.authors) {
      names.push(author);
    }
    if (details.properties) {
      names.push(t("properties"));
    }
    if (details.alternativeText) {
      names.push(t("alternativeText"));
    }
    if (details.hidden) {
      names.push(t("hidden"));
    }
  }
  const description =
    file.status === "unchecked" ? t("unchecked") : format.list(names);
  return (
    <>
      <SkillAccessRow
        media={null}
        name={file.path}
        detail={file.status === "clean" ? t("clean") : description}
      >
        {file.status !== "clean" && (
          <Button
            size="sm"
            variant="ghost"
            aria-expanded={expanded}
            onClick={() => setExpanded(!expanded)}
          >
            {accepted
              ? labels("knowledge.agentSkills.accessAsIs")
              : labels("avt.mode.review")}
          </Button>
        )}
      </SkillAccessRow>
      {expanded && (
        <div className="flex flex-col gap-2 px-4 pt-1 pb-3">
          <p className="text-sm">{t("asIsWarning")}</p>
          <div className="flex flex-wrap justify-end gap-2">
            {typeof onEdit === "string" ? (
              <Button
                size="sm"
                variant="outline"
                nativeButton={false}
                render={
                  <Link
                    to="/knowledge/tools/skills/$skillId"
                    params={{ skillId: onEdit }}
                    search={{ file: file.path }}
                    target="_blank"
                    rel="noopener noreferrer"
                  />
                }
              >
                {labels("knowledge.agentSkills.accessEditFirst")}
              </Button>
            ) : (
              <Button size="sm" variant="outline" onClick={onEdit}>
                {labels("knowledge.agentSkills.accessEditFirst")}
              </Button>
            )}
            <Button
              size="sm"
              onClick={() => {
                onAccept();
                setExpanded(false);
              }}
            >
              {labels("knowledge.agentSkills.accessAsIs")}
            </Button>
          </div>
        </div>
      )}
    </>
  );
};

export const SkillAccessFiles = ({
  review,
  accepted,
  accept,
  edit,
}: {
  review: Review;
  accepted: readonly string[];
  accept: (path: string) => void;
  edit: ((path: string) => void) | string;
}) => {
  const t = useTranslations("knowledge.agentSkills.share");
  const flagged = review.files.filter((file) => file.status !== "clean");
  if (!flagged.length) {
    return null;
  }
  return (
    <>
      <List>
        {flagged.map((file) => (
          <ReviewRow
            key={file.path}
            file={file}
            accepted={accepted.includes(file.path)}
            onAccept={() => accept(file.path)}
            onEdit={typeof edit === "string" ? edit : () => edit(file.path)}
          />
        ))}
      </List>
      <p className="text-muted-foreground text-sm">{t("checkNames")}</p>
    </>
  );
};
