import { useRef, useState } from "react";
import type { KeyboardEvent } from "react";

import { filterBySearchQuery } from "@stll/text-normalize/search-query-matcher";
import { Button } from "@stll/ui/components/button";
import { List, ListItem, ListItemTitle } from "@stll/ui/list";
import { SearchField } from "@stll/ui/search-field";
import { DEFAULT_SKILL_ICON, isSkillIcon } from "@stll/ui/skill-icon";
import { SkillMark } from "@stll/ui/skill-mark";
import { TruncatedText } from "@stll/ui/truncated-text";

import type { Translate } from "@/components/panel";
import { env } from "@/env";
import type { AssistSkill } from "@/hooks/assist-turns.logic";
import { useEmailSkills } from "@/hooks/use-email-skills";
import { buildSkillsUrl } from "@/lib/saved-email-url";

const SEARCH_FROM = 8;

type SkillPickerProps = {
  onClose: () => void;
  onPick: (skill: AssistSkill) => void;
  onSlashErased: (() => void) | null;
  t: Translate;
  workspaceId: string | null;
};

/** Replaces the starter actions while choosing a skill. */
export const SkillPicker = ({
  onClose,
  onPick,
  onSlashErased,
  t,
  workspaceId,
}: SkillPickerProps) => {
  const [query, setQuery] = useState("");
  const { reload, state } = useEmailSkills(workspaceId);
  const rows = useRef<HTMLDivElement>(null);
  const skills =
    state.type === "ready"
      ? state.skills
          .filter((skill) => skill.needs === null)
          .map(({ chat, name, description, icon }) => ({
            chat,
            name,
            description,
            icon: isSkillIcon(icon) ? icon : DEFAULT_SKILL_ICON,
          }))
      : [];
  const searchable = skills.length >= SEARCH_FROM;
  const found = filterBySearchQuery({
    items: skills,
    fields: ({ name }) => [name],
    query: query.trim(),
  });
  const names = new Set<string>();
  const repeated = new Set<string>();
  for (const { name } of skills) {
    const key = name.trim().toLowerCase();
    if (names.has(key)) {
      repeated.add(key);
    }
    names.add(key);
  }
  const handleKey = (event: KeyboardEvent<HTMLElement>) => {
    if (event.defaultPrevented || event.nativeEvent.isComposing) {
      return;
    }
    if (event.key === "Escape") {
      event.preventDefault();
      onClose();
      return;
    }
    const input = event.target instanceof HTMLInputElement;
    if (event.key === "Backspace" && onSlashErased && query === "") {
      event.preventDefault();
      onSlashErased();
      return;
    }
    const choices =
      rows.current?.querySelectorAll<HTMLButtonElement>("[data-skill]");
    if (choices === undefined || choices.length === 0) {
      return;
    }
    if (input && event.key === "Enter") {
      event.preventDefault();
      choices.item(0).click();
      return;
    }
    if (event.key === "ArrowDown" || event.key === "ArrowUp") {
      event.preventDefault();
      const position =
        event.target instanceof HTMLButtonElement
          ? Array.from(choices).indexOf(event.target)
          : -1;
      const next = event.key === "ArrowDown" ? position + 1 : position - 1;
      choices.item(Math.min(choices.length - 1, Math.max(0, next))).focus();
    }
  };
  return (
    <div
      role="region"
      aria-label={t("skills")}
      className="flex flex-col gap-2"
      ref={rows}
    >
      <div className="flex items-center justify-between px-1">
        <span className="text-sm font-medium">{t("skills")}</span>
        <Button
          data-skill-back=""
          autoFocus={state.type !== "ready" || skills.length === 0}
          onKeyDown={handleKey}
          variant="ghost"
          size="sm"
          onClick={onClose}
        >
          {t("back")}
        </Button>
      </div>
      {searchable ? (
        <SearchField
          onKeyDown={handleKey}
          autoFocus
          aria-label={t("searchSkills")}
          placeholder={t("searchSkills")}
          value={query}
          onValueChange={setQuery}
          clearLabel={t("clearSearch")}
        />
      ) : null}
      <List>
        {state.type === "loading" ? (
          <p className="text-muted-foreground px-3 py-2 text-sm" role="status">
            {t("loadingSkills")}
          </p>
        ) : null}
        {state.type === "failed" ? (
          <div className="p-3 text-sm" role="alert">
            {t("skillsLoadError")}{" "}
            <Button
              onKeyDown={handleKey}
              variant="ghost"
              size="sm"
              onClick={() => {
                rows.current
                  ?.querySelector<HTMLButtonElement>("[data-skill-back]")
                  ?.focus();
                reload();
              }}
            >
              {t("tryAgain")}
            </Button>
          </div>
        ) : null}
        {state.type === "ready" && found.length === 0 ? (
          <p className="text-muted-foreground px-3 py-2 text-sm" role="status">
            {skills.length ? t("noSkillMatches", { query }) : t("noSkillsHere")}
          </p>
        ) : null}
        {found.map((skill, index) => (
          <ListItem
            className="group min-h-10 gap-2 px-3 py-1.5"
            key={skill.chat.id}
            render={
              <Button
                onKeyDown={handleKey}
                data-skill=""
                autoFocus={index === 0 && !searchable}
                variant="plain"
                onClick={() => onPick(skill)}
              />
            }
          >
            <SkillMark icon={skill.icon} size={24} />
            <div className="flex min-w-0 flex-1 flex-col items-start">
              <TruncatedText className="max-w-full text-sm">
                <bdi>{skill.name}</bdi>
              </TruncatedText>
              <span
                className={
                  repeated.has(skill.name.trim().toLowerCase())
                    ? "text-muted-foreground text-start text-xs whitespace-normal"
                    : "text-muted-foreground hidden text-start text-xs whitespace-normal group-hover:block group-focus-visible:block"
                }
              >
                <bdi>{skill.description}</bdi>
              </span>
            </div>
          </ListItem>
        ))}
        <ListItem
          className="text-muted-foreground min-h-10 px-3 py-1.5"
          render={
            <a
              onKeyDown={handleKey}
              href={buildSkillsUrl(env.webOrigin)}
              rel="noreferrer"
              target="_blank"
            />
          }
        >
          <ListItemTitle className="text-sm">{t("moreSkills")}</ListItemTitle>
        </ListItem>
      </List>
    </div>
  );
};
