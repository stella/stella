import { getRouteApi, useMatch } from "@tanstack/react-router";

import { SKILL_FILE_NAME } from "@stll/skills/format";
import { BidiText } from "@stll/ui/bidi-text";
import { BreadcrumbItem, BreadcrumbSeparator } from "@stll/ui/breadcrumb";
import { SkillMark } from "@stll/ui/skill-mark";
import { TruncatedText } from "@stll/ui/truncated-text";

import { NameWithSwitcher } from "@/components/breadcrumbs/name-with-switcher";
import { BreadcrumbQueryContent } from "@/components/breadcrumbs/query-content";
import { BreadcrumbLink, KEPT_CRUMB } from "@/components/breadcrumbs/shared";
import { SkillFileSwitcher } from "@/components/breadcrumbs/skill-file-switcher";
import { skillSwitcherFiles } from "@/components/breadcrumbs/skill-file-switcher.logic";
import { FULL_SCREEN_ROOT } from "@/components/inspector/skill-history/full-screen-toggle";
import { useSkillView } from "@/components/inspector/skill-history/use-skill-view";
import { useFormattingLocale } from "@/i18n/formatting-context";
import { useSkillLabel } from "@/lib/knowledge/built-in-skills";
import { skillPageView } from "@/lib/knowledge/skill-file-address";
import { queryView } from "@/lib/query-view.logic";

const skillRoute = getRouteApi("/knowledge/tools_/skills/$skillId");
const toolEntryRoute = getRouteApi("/knowledge/tools_/$entry");

/** An organization's skill: its name, read for the organization. */
export const SkillBreadcrumb = () => {
  const skillLabel = useSkillLabel();
  const skillId = skillRoute.useParams({ select: (params) => params.skillId });
  // The review of the skill's changes shares this crumb and shows no file.
  const page = useMatch({
    from: "/knowledge/tools_/skills/$skillId",
    select: ({ search }) => ({
      looksAtDraft: search.draft === true,
      currentPath:
        skillPageView(search) === "text" && search.proposalId === undefined
          ? (search.file ?? SKILL_FILE_NAME)
          : null,
    }),
    shouldThrow: false,
  });
  // The copy on the page is the one whose files are listed.
  const { changes, detail, missing, state } = useSkillView({
    lookAtDraft: page?.looksAtDraft === true,
    skillId,
  });
  const skillView = missing ?? queryView(detail);

  if (skillView.type !== "items") {
    return <BreadcrumbQueryContent view={skillView} />;
  }
  const skill = skillView.items;
  const currentPath = page?.currentPath ?? null;
  const switcher =
    page !== undefined ? (
      <SkillFiles
        changes={state === "published" ? null : changes}
        currentPath={currentPath}
        resources={skill.resources}
        skillId={skillId}
      />
    ) : null;
  // The page is the skill's until one of its files takes its place.
  const showsFile = currentPath !== null && currentPath !== SKILL_FILE_NAME;
  return (
    <>
      <BreadcrumbQueryContent view={skillView} />
      <BreadcrumbLink
        action={showsFile ? undefined : switcher}
        isParent={showsFile}
        keepsName
        to="/knowledge/tools/skills/$skillId"
      >
        <SkillMark
          className="me-1.5 align-middle"
          icon={skill.icon}
          size={16}
        />
        {skillLabel({
          skillDisplayName: skill.name,
          skillId: skill.id,
          skillName: skill.slug,
        })}
      </BreadcrumbLink>
      {showsFile && (
        <>
          <BreadcrumbSeparator className="shrink-0" />
          <BreadcrumbItem {...KEPT_CRUMB}>
            <NameWithSwitcher switcher={switcher}>
              <TruncatedText
                aria-current="page"
                className="text-foreground font-medium"
              >
                <BidiText>{currentPath.split("/").at(-1)}</BidiText>
              </TruncatedText>
            </NameWithSwitcher>
          </BreadcrumbItem>
        </>
      )}
    </>
  );
};

type SkillFilesProps = Omit<
  Parameters<typeof skillSwitcherFiles>[0],
  "locale"
> & { currentPath: string | null; skillId: string };

/** The way to the skill's files, beside the name of what is on screen. */
const SkillFiles = ({ currentPath, skillId, ...files }: SkillFilesProps) => {
  const locale = useFormattingLocale();
  return (
    // Choosing a file leaves the focus here, where Escape still leaves full
    // screen.
    <span className="shrink-0" {...FULL_SCREEN_ROOT}>
      <SkillFileSwitcher
        currentPath={currentPath}
        files={skillSwitcherFiles({ ...files, locale })}
        skillId={skillId}
      />
    </span>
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
