import { useId, useRef, useState } from "react";

import { useTranslations } from "use-intl";

import { SKILL_ICON_GROUPS } from "@stll/api-contract/skill-icon";
import type {
  SkillIconGroup,
  SkillIconName,
} from "@stll/api-contract/skill-icon";
import { filterBySearchQuery } from "@stll/text-normalize/search-query-matcher";
import { Button } from "@stll/ui/button";
import { ChevronDownIcon } from "@stll/ui/icons";
import { Popover, PopoverPanel, PopoverTrigger } from "@stll/ui/popover";
import { ScrollArea } from "@stll/ui/scroll-area";
import { SearchField } from "@stll/ui/search-field";
import { cn } from "@stll/ui/utils";

import { CollectionEmpty } from "@/components/collection-empty";
import { toSearchQuery } from "@/components/collection-empty.logic";
import { SkillMark } from "@/components/skill-mark";
import {
  skillIconSearchWords,
  suggestSkillIcons,
} from "@/lib/knowledge/skill-icon-suggestions";

type SkillIconPickerProps = {
  icon: SkillIconName;
  onPick: (icon: SkillIconName) => void;
  /** What the suggested icons are read from. */
  skill: { description: string; name: string };
};

const GROUPS = [
  "contracts",
  "disputes",
  "company",
  "people",
  "public",
  "work",
] as const satisfies readonly SkillIconGroup[];

/** A skill's icon as a button that opens the set it is picked from. */
export const SkillIconPicker = ({
  icon,
  onPick,
  skill,
}: SkillIconPickerProps) => {
  const t = useTranslations();
  const tIcons = useTranslations("knowledge.agentSkills.icons");
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState("");
  const field = useRef<HTMLInputElement>(null);
  const groups = GROUPS.map((group) => ({
    group,
    icons: filterBySearchQuery<SkillIconName>({
      fields: (name) => [
        tIcons(`names.${name}`),
        ...skillIconSearchWords(name),
      ],
      items: SKILL_ICON_GROUPS[group],
      query,
    }),
  })).filter(({ icons }) => icons.length > 0);
  const suggested = open && query.trim() === "" ? suggestSkillIcons(skill) : [];
  const pick = (name: SkillIconName) => {
    onPick(name);
    setOpen(false);
  };
  const label = tIcons("change", { name: tIcons(`names.${icon}`) });
  return (
    <Popover
      onOpenChange={(next) => {
        setOpen(next);
        setQuery("");
      }}
      open={open}
    >
      <PopoverTrigger
        render={<Button aria-label={label} title={label} variant="ghost" />}
      >
        <SkillMark icon={icon} size={28} />
        <ChevronDownIcon />
      </PopoverTrigger>
      <PopoverPanel align="start" className="w-83">
        <SearchField
          aria-label={tIcons("search")}
          clearLabel={t("common.clearSearch")}
          onValueChange={setQuery}
          placeholder={tIcons("search")}
          ref={field}
          value={query}
        />
        {groups.length === 0 ? (
          <CollectionEmpty
            elsewhere={null}
            filters={null}
            layout="inline"
            noRecords={t("common.noResults")}
            search={{
              field,
              onClear: () => setQuery(""),
              query: toSearchQuery(query),
            }}
          />
        ) : (
          <ScrollArea className="-me-3 h-96" data-slot="skill-icon-groups">
            <div className="flex flex-col gap-3 ps-0.5 pe-3">
              {suggested.length > 0 && (
                <IconGrid
                  current={icon}
                  icons={suggested}
                  onPick={pick}
                  title={t("common.suggested")}
                />
              )}
              {groups.map(({ group, icons }) => (
                <IconGrid
                  current={icon}
                  icons={icons}
                  key={group}
                  onPick={pick}
                  title={tIcons(`groups.${group}`)}
                />
              ))}
            </div>
          </ScrollArea>
        )}
      </PopoverPanel>
    </Popover>
  );
};

type IconGridProps = {
  current: SkillIconName;
  icons: readonly SkillIconName[];
  onPick: (icon: SkillIconName) => void;
  title: string;
};

const IconGrid = ({ current, icons, onPick, title }: IconGridProps) => {
  const tIcons = useTranslations("knowledge.agentSkills.icons");
  const titleId = useId();
  return (
    <div aria-labelledby={titleId} className="flex flex-col gap-1" role="group">
      <p
        className="text-muted-foreground bg-popover sticky top-0 z-10 py-1 text-xs"
        id={titleId}
      >
        {title}
      </p>
      <div className="grid grid-cols-7 justify-items-center gap-0.5 sm:grid-cols-8">
        {icons.map((name) => (
          <Button
            aria-label={tIcons(`names.${name}`)}
            aria-pressed={name === current}
            key={name}
            onClick={() => onPick(name)}
            size="icon"
            title={tIcons(`names.${name}`)}
            variant="ghost"
          >
            <span
              className={cn(
                "flex rounded-lg",
                name === current && "ring-2 ring-(--choice-border)",
              )}
            >
              <SkillMark icon={name} size={28} />
            </span>
          </Button>
        ))}
      </div>
    </div>
  );
};
