import { useState } from "react";

import { useNavigate } from "@tanstack/react-router";
import { useTranslations } from "use-intl";

import { BidiText } from "@stll/ui/bidi-text";
import { CommandItem } from "@stll/ui/command";
import { CheckIcon } from "@stll/ui/icons";
import { TruncatedText } from "@stll/ui/truncated-text";

import { BreadcrumbSwitcher } from "@/components/breadcrumbs/breadcrumb-switcher";
import {
  matchingSkillFiles,
  type SwitcherFile,
} from "@/components/breadcrumbs/skill-file-switcher.logic";
import { SkillFileIcon } from "@/components/skill-changes/skill-file-icon";
import { SkillFileChangeBadge } from "@/components/skill-publishing/skill-change-row";
import { detached } from "@/lib/detached";
import { skillFileSearch } from "@/lib/knowledge/skill-file-address";

type SkillFileSwitcherProps = {
  currentPath: string;
  files: readonly SwitcherFile[];
  skillId: string;
};

/**
 * The breadcrumb's caret beside the open file: the skill's instructions and
 * its files in their folders, with what the draft changed in each. Choosing
 * one opens it in the page in place of this one.
 */
export const SkillFileSwitcher = ({
  currentPath,
  files,
  skillId,
}: SkillFileSwitcherProps) => {
  const t = useTranslations();
  const navigate = useNavigate();
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState("");
  const visible = matchingSkillFiles(files, query);

  const changeOpen = (next: boolean) => {
    setOpen(next);
    if (!next) {
      setQuery("");
    }
  };

  const openFile = (path: string) => {
    changeOpen(false);
    if (path === currentPath) {
      return;
    }
    detached(
      navigate({
        params: { skillId },
        search: (search) => skillFileSearch(search, path),
        to: "/knowledge/tools/skills/$skillId",
      }),
      "skill-file-switcher.navigate",
    );
  };

  return (
    <BreadcrumbSwitcher
      label={t("knowledge.agentSkills.fileSwitcher.trigger")}
      onOpenChange={changeOpen}
      onQueryChange={setQuery}
      open={open}
      query={query}
      searchPlaceholder={t(
        "knowledge.agentSkills.fileSwitcher.searchPlaceholder",
      )}
    >
      {visible.length === 0 ? (
        <p className="text-muted-foreground px-2 py-1.5 text-sm">
          {t("common.noResults")}
        </p>
      ) : null}
      {visible.map(({ change, folder, name, path }) => {
        const isCurrent = path === currentPath;
        return (
          <CommandItem
            aria-current={isCurrent ? "page" : undefined}
            disabled={change === "deleted"}
            key={`${change ?? ""}:${path}`}
            onClick={() => openFile(path)}
            value={`${change ?? ""}:${path}`}
          >
            <SkillFileIcon fileName={name} />
            <TruncatedText render={<BidiText as="span" />}>
              {folder === "" ? null : (
                <span className="text-muted-foreground">{`${folder}/`}</span>
              )}
              {name}
            </TruncatedText>
            {change === undefined && !isCurrent ? null : (
              <span className="ms-auto flex shrink-0 items-center gap-1.5">
                {change !== undefined && (
                  <SkillFileChangeBadge change={change} />
                )}
                {isCurrent && <CheckIcon />}
              </span>
            )}
          </CommandItem>
        );
      })}
    </BreadcrumbSwitcher>
  );
};
