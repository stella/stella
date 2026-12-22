import { getRouteApi, useMatch, useSearch } from "@tanstack/react-router";

import { SKILL_FILE_NAME } from "@stll/skills/format";
import { BidiText } from "@stll/ui/bidi-text";
import { BreadcrumbItem, BreadcrumbSeparator } from "@stll/ui/breadcrumb";
import { TruncatedText } from "@stll/ui/truncated-text";

import { BreadcrumbQueryContent } from "@/components/breadcrumbs/query-content";
import { BreadcrumbLink } from "@/components/breadcrumbs/shared";
import { SkillFileSwitcher } from "@/components/breadcrumbs/skill-file-switcher";
import { skillSwitcherFiles } from "@/components/breadcrumbs/skill-file-switcher.logic";
import { FULL_SCREEN_ROOT } from "@/components/inspector/skill-history/full-screen-toggle";
import { useSkillView } from "@/components/inspector/skill-history/use-skill-view";
import { useFormattingLocale } from "@/i18n/formatting-context";
import { useSkillLabel } from "@/lib/knowledge/built-in-skills";
import { queryView } from "@/lib/query-view.logic";

const skillRoute = getRouteApi("/knowledge/tools_/skills/$skillId");
const toolEntryRoute = getRouteApi("/knowledge/tools_/$entry");

/** An organization's skill: its name, read for the organization. */
export const SkillBreadcrumb = () => {
  const skillLabel = useSkillLabel();
  const skillId = skillRoute.useParams({ select: (params) => params.skillId });
  // The page may show a reader the draft; its files are listed as they are
  // published, as is all that is said about the skill outside that page.
  const { changes, detail, state } = useSkillView({ skillId });
  const skillView = queryView(detail);
  // The review of the skill's changes shares this crumb and shows no file.
  const showsFiles = useMatch({
    from: "/knowledge/tools_/skills/$skillId",
    select: () => true,
    shouldThrow: false,
  });
  const openPath = useSearch({
    select: (search) => ("file" in search ? search.file : undefined),
    strict: false,
  });

  if (skillView.type !== "items") {
    return <BreadcrumbQueryContent view={skillView} />;
  }
  const skill = skillView.items;
  return (
    <>
      <BreadcrumbQueryContent view={skillView} />
      <BreadcrumbLink
        isParent={showsFiles === true}
        to="/knowledge/tools/skills/$skillId"
      >
        {skillLabel({
          skillDisplayName: skill.name,
          skillId: skill.id,
          skillName: skill.slug,
        })}
      </BreadcrumbLink>
      {showsFiles === true && (
        <>
          <BreadcrumbSeparator className="shrink-0" />
          <SkillFileCrumb
            changes={state === "published" ? null : changes}
            currentPath={openPath ?? SKILL_FILE_NAME}
            resources={skill.resources}
            skillId={skillId}
          />
        </>
      )}
    </>
  );
};

type SkillFileCrumbProps = Omit<
  Parameters<typeof skillSwitcherFiles>[0],
  "locale"
> & { currentPath: string; skillId: string };

/** The file of the skill on screen, and the way to its other files. */
const SkillFileCrumb = ({
  currentPath,
  skillId,
  ...files
}: SkillFileCrumbProps) => {
  const locale = useFormattingLocale();
  return (
    // Choosing a file leaves the focus here, where Escape still leaves full
    // screen.
    <BreadcrumbItem className="min-w-0" {...FULL_SCREEN_ROOT}>
      <TruncatedText className="text-foreground font-semibold">
        <BidiText>{currentPath.split("/").at(-1)}</BidiText>
      </TruncatedText>
      <SkillFileSwitcher
        currentPath={currentPath}
        files={skillSwitcherFiles({ ...files, locale })}
        skillId={skillId}
      />
    </BreadcrumbItem>
  );
};

/** A published tool: its name comes with the page. */
export const ToolBreadcrumb = () => {
  const entry = toolEntryRoute.useParams({ select: (params) => params.entry });
  const toolName = toolEntryRoute.useMatch({
    select: (match) => match.loaderData?.displayName ?? null,
  });
  return (
    <BreadcrumbLink to="/knowledge/tools/$entry">
      {toolName ?? entry}
    </BreadcrumbLink>
  );
};
