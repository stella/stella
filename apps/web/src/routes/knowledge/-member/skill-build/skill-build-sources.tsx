import type { ReactNode } from "react";

import { Link } from "@tanstack/react-router";
import { panic } from "better-result";
import { useTranslations } from "use-intl";

import {
  type SkillBuildSource,
  skillBuildSourceKey,
} from "@stll/api-contract/skill-build";
import { Button } from "@stll/ui/button";
import {
  List,
  ListGroup,
  ListGroupDescription,
  ListGroupHeader,
  ListGroupHeading,
  ListGroupTitle,
  ListItem,
  ListItemActions,
  ListItemContent,
  ListItemDescription,
  ListItemStatus,
  ListItemTitle,
} from "@stll/ui/list";

import { useFormatter } from "@/i18n/formatting-context";
import { parseDeterministicDate } from "@/lib/deterministic-date";
import {
  countSources,
  missingSourceReason,
  SKILL_SOURCE_GROUPS,
  type SkillSourceGroup,
  sourcesInGroup,
} from "@/routes/knowledge/-member/skill-build/skill-build.logic";

type SkillBuildSourcesProps = {
  onRemove: (key: string) => void;
  /** The source whose removal is being saved. */
  removingKey: string | null;
  sources: readonly SkillBuildSource[];
};

/** What the skill is built from, as far as the chat has found it. */
export const SkillBuildSources = ({
  onRemove,
  removingKey,
  sources,
}: SkillBuildSourcesProps) => {
  const t = useTranslations();
  const tNew = useTranslations("knowledge.agentSkills.create");
  if (sources.length === 0) {
    return (
      <p className="text-muted-foreground text-sm">{tNew("sourcesEmpty")}</p>
    );
  }
  return SKILL_SOURCE_GROUPS.map((group) => {
    const grouped = sourcesInGroup(sources, group);
    return grouped.length === 0 ? null : (
      <ListGroup className="w-full" key={group}>
        <ListGroupHeader>
          <ListGroupHeading>
            <ListGroupTitle>{tNew(GROUP_TITLE_KEY[group])}</ListGroupTitle>
          </ListGroupHeading>
          <ListGroupDescription>
            {group === "extras"
              ? t("workspaces.filesystem.fileCount", {
                  count: countSources(grouped),
                })
              : tNew(GROUP_ORIGIN_KEY[group])}
          </ListGroupDescription>
        </ListGroupHeader>
        <List>
          {grouped.map((source) => {
            const key = skillBuildSourceKey(source);
            return (
              <SourceRow
                action={
                  <SourceAction
                    isRemoving={removingKey === key}
                    onRemove={() => onRemove(key)}
                    source={source}
                  />
                }
                key={key}
                source={source}
              />
            );
          })}
        </List>
      </ListGroup>
    );
  });
};

const GROUP_TITLE_KEY = {
  law: "sourcesLaw",
  books: "sourcesBooks",
  extras: "sourcesExtras",
} as const satisfies Record<SkillSourceGroup, string>;

const GROUP_ORIGIN_KEY = {
  law: "foundByStella",
  books: "fromYourLibrary",
} as const satisfies Record<Exclude<SkillSourceGroup, "extras">, string>;

const SourceRow = ({
  action,
  source,
}: {
  action: ReactNode;
  source: SkillBuildSource;
}) => {
  const tNew = useTranslations("knowledge.agentSkills.create");
  const missing = useMissingLine(source);
  const line = useSourceLine(source);
  return (
    <ListItem>
      {missing === null ? (
        <ListItemStatus tone="success">
          <span className="sr-only">{tNew("sourceReady")}</span>
        </ListItemStatus>
      ) : (
        <ListItemStatus tone="warning" />
      )}
      <ListItemContent>
        <ListItemTitle>{source.title}</ListItemTitle>
        {missing !== null && (
          <ListItemDescription>{missing}</ListItemDescription>
        )}
        {line !== null && <ListItemDescription>{line}</ListItemDescription>}
      </ListItemContent>
      <ListItemActions>{action}</ListItemActions>
    </ListItem>
  );
};

const SourceAction = ({
  isRemoving,
  onRemove,
  source,
}: {
  isRemoving: boolean;
  onRemove: () => void;
  source: SkillBuildSource;
}) => {
  const t = useTranslations();
  const tNew = useTranslations("knowledge.agentSkills.create");
  switch (source.kind) {
    case "statute":
    case "case_law":
      return null;
    case "book":
    case "extra":
      return source.reference.type === "wanted" ? (
        <Button
          render={<Link to="/knowledge/library" />}
          size="sm"
          variant="ghost"
        >
          {tNew("addBook")}
        </Button>
      ) : (
        <Button
          aria-label={tNew("removeSource", { title: source.title })}
          disabled={isRemoving}
          disabledReason={t("common.saving")}
          onClick={onRemove}
          size="sm"
          variant="ghost"
        >
          {t("common.remove")}
        </Button>
      );
    default:
      source satisfies never;
      return panic("Unknown skill source kind");
  }
};

/** Says why a source is not at hand yet, so its dot never does so alone. */
const useMissingLine = (source: SkillBuildSource): string | null => {
  const tNew = useTranslations("knowledge.agentSkills.create");
  if (source.reference.type === "external") {
    return tNew("sourceOutside", { source: source.reference.reference });
  }
  return missingSourceReason(source) === null ? null : tNew("bookMissing");
};

/** What a source is for, or else what stella holds of it. */
const useSourceLine = (source: SkillBuildSource): string | null => {
  const tNew = useTranslations("knowledge.agentSkills.create");
  const format = useFormatter();
  if (source.note !== null) {
    return source.note;
  }
  if (source.lawAsOf !== null) {
    const date = parseDeterministicDate(source.lawAsOf);
    return tNew(source.kind === "book" ? "bookLawAsOf" : "lawAsOf", {
      date:
        date === null
          ? source.lawAsOf
          : format.dateTime(date, { dateStyle: "long", timeZone: "UTC" }),
    });
  }
  const { reference } = source;
  switch (reference.type) {
    case "eli":
      return tNew("statuteInStella");
    case "decision":
      return tNew("decisionInStella");
    case "external":
    case "library_edition":
    case "file":
    case "wanted":
      return null;
    default:
      reference satisfies never;
      return panic("Unknown skill source reference");
  }
};
