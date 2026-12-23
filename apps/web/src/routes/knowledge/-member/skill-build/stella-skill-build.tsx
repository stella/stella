import { useState } from "react";

import { useQuery } from "@tanstack/react-query";
import { panic, Result } from "better-result";
import { useTranslations } from "use-intl";

import type { SkillBuildDefaults } from "@stll/api-contract/skill-build";
import { Button } from "@stll/ui/button";
import { ScrollArea } from "@stll/ui/scroll-area";
import { Tabs, TabsList, TabsPanel, TabsTab } from "@stll/ui/tabs";

import { FileTreeRowPending } from "@/components/file-tree/file-tree.pending";
import { useFormatter } from "@/i18n/formatting-context";
import { detached } from "@/lib/detached";
import { skillDetailOptions } from "@/lib/knowledge/queries";
import {
  type SkillBuild,
  threadSkillBuildOptions,
} from "@/lib/knowledge/skill-build-queries";
import { queryView } from "@/lib/query-view.logic";
import { useQueryViewError } from "@/lib/use-query-view";
import { SkillBlindTests } from "@/routes/knowledge/-components/skill-blind-tests/skill-blind-tests";
import { SkillBuildPending } from "@/routes/knowledge/-member/new-skill.pending";
import { SkillBuildChecks } from "@/routes/knowledge/-member/skill-build/skill-build-checks";
import { SkillBuildFields } from "@/routes/knowledge/-member/skill-build/skill-build-fields";
import {
  SkillBuildFiles,
  SkillEntryRow,
} from "@/routes/knowledge/-member/skill-build/skill-build-files";
import { SkillBuildLoadFailed } from "@/routes/knowledge/-member/skill-build/skill-build-load-failed";
import { SkillBuildSources } from "@/routes/knowledge/-member/skill-build/skill-build-sources";
import { countSources } from "@/routes/knowledge/-member/skill-build/skill-build.logic";
import { useSkillBuildEdit } from "@/routes/knowledge/-member/skill-build/use-skill-build-edit";

type StellaSkillBuildProps = {
  onOpenSkill: (skillId: string) => void;
  onUseOwnFiles: () => void;
  onUseTemplate: () => void;
  organizationId: string;
  /** The skill the chat saved; undefined until it has. */
  skillId: string | undefined;
  threadId: string;
  userId: string;
};

/** What the chat has so far: the files, their sources and the checks. */
export const StellaSkillBuild = (props: StellaSkillBuildProps) => {
  const tNew = useTranslations("knowledge.agentSkills.create");
  const { organizationId, threadId, userId } = props;
  const view = queryView(
    useQuery(threadSkillBuildOptions(organizationId, userId, threadId)),
  );
  useQueryViewError(view, "StellaSkillBuild:build");
  switch (view.type) {
    case "pending":
    case "empty":
      return <SkillBuildPending />;
    case "error":
      return (
        <SkillBuildLoadFailed
          className="mx-auto w-full max-w-4xl px-6 py-5"
          onRetry={() => detached(view.retry(), "new-skill.retry-build")}
        />
      );
    case "items":
      return (
        <>
          {view.refetchError !== undefined && (
            <SkillBuildLoadFailed
              className="mx-auto w-full max-w-4xl px-6 py-3"
              message={tNew("refreshFailed")}
              onRetry={() => detached(view.retry(), "new-skill.refresh-build")}
            />
          )}
          <SkillBuildTabs
            {...props}
            build={view.items.build}
            defaults={view.items.defaults}
          />
        </>
      );
    default:
      view satisfies never;
      return panic("Unhandled query view");
  }
};

const SkillBuildTabs = ({
  build,
  defaults,
  onOpenSkill,
  onUseOwnFiles,
  onUseTemplate,
  organizationId,
  skillId,
  threadId,
  userId,
}: StellaSkillBuildProps & {
  build: SkillBuild | null;
  /** What the first write stores; null once it has. */
  defaults: SkillBuildDefaults | null;
}) => {
  const t = useTranslations();
  const tNew = useTranslations("knowledge.agentSkills.create");
  const format = useFormatter();
  const edit = useSkillBuildEdit({ organizationId, threadId, userId });
  const [tab, setTab] = useState("files");

  const sources = build === null ? [] : build.sources;
  const checks = build === null ? [] : build.checks;
  const sourceCount = countSources(sources);
  const openCount = checks.filter(({ state }) => state === "unverified").length;

  return (
    <Tabs
      className="min-h-0 flex-1"
      onValueChange={(value) => setTab(String(value))}
      value={tab}
    >
      <div className="border-b px-6">
        <TabsList className="mx-auto w-full max-w-4xl" variant="underline">
          <TabsTab value="files">{t("common.files")}</TabsTab>
          <TabsTab value="sources">
            {t("chat.webSearch.sources")}
            {sourceCount > 0 && (
              <span className="text-muted-foreground font-normal">
                {format.number(sourceCount)}
              </span>
            )}
          </TabsTab>
          <TabsTab value="checks">
            {tNew("checks")}
            {openCount > 0 && (
              <span className="text-muted-foreground font-normal">
                {tNew("openChecks", { count: format.number(openCount) })}
              </span>
            )}
          </TabsTab>
          {skillId !== undefined && (
            <TabsTab value="tests">
              {t("knowledge.agentSkills.blindTests.title")}
            </TabsTab>
          )}
        </TabsList>
      </div>
      <ScrollArea axis="vertical" className="min-h-0 flex-1">
        <div className="mx-auto w-full max-w-4xl px-6 py-5">
          <TabsPanel value="files">
            <div className="flex flex-col items-start gap-3">
              {skillId !== undefined ? (
                <SavedFiles
                  notes={notesOf(build)}
                  onOpen={() => onOpenSkill(skillId)}
                  organizationId={organizationId}
                  skillId={skillId}
                  userId={userId}
                />
              ) : (
                <>
                  {(build === null || build.folders.length === 0) && (
                    <SkillBuildFields
                      country={
                        edit.isPending && edit.variables.type === "country"
                          ? edit.variables.country
                          : ((build ?? defaults)?.country ?? null)
                      }
                      language={
                        edit.isPending && edit.variables.type === "language"
                          ? edit.variables.language
                          : ((build ?? defaults)?.language ?? null)
                      }
                      onCountryChange={(country) =>
                        edit.mutate({ type: "country", country })
                      }
                      onLanguageChange={(language) =>
                        edit.mutate({ type: "language", language })
                      }
                      organizationId={organizationId}
                      userId={userId}
                    />
                  )}
                  {build !== null && build.folders.length > 0 ? (
                    <SkillBuildFiles
                      notes={notesOf(build)}
                      paths={build.folders}
                      use={{
                        type: "proposal",
                        onRelocate: async (relocation) =>
                          Result.isOk(
                            await Result.tryPromise(
                              async () =>
                                await edit.mutateAsync({
                                  type: "relocate",
                                  ...relocation,
                                }),
                            ),
                          ),
                      }}
                    />
                  ) : (
                    <>
                      <div className="w-full rounded-xl border p-2">
                        <SkillEntryRow note={tNew("emptyFile")} />
                      </div>
                      <p className="text-muted-foreground text-sm">
                        {tNew("foldersHint")}
                      </p>
                      <div className="-ms-3 flex flex-wrap">
                        <Button onClick={onUseOwnFiles} variant="link">
                          {tNew("haveFiles")}
                        </Button>
                        <Button onClick={onUseTemplate} variant="link">
                          {tNew("fromTemplate")}
                        </Button>
                      </div>
                    </>
                  )}
                </>
              )}
            </div>
          </TabsPanel>
          <TabsPanel value="sources">
            <div className="flex flex-col items-start gap-5">
              <SkillBuildSources
                onRemove={(key) => edit.mutate({ type: "remove_source", key })}
                removingKey={
                  edit.isPending && edit.variables.type === "remove_source"
                    ? edit.variables.key
                    : null
                }
                sources={sources}
              />
            </div>
          </TabsPanel>
          <TabsPanel value="checks">
            <div className="flex flex-col items-start gap-4">
              <SkillBuildChecks checks={checks} />
            </div>
          </TabsPanel>
          {skillId !== undefined && (
            <TabsPanel value="tests">
              <SkillBlindTests
                organizationId={organizationId}
                skillId={skillId}
                userId={userId}
              />
            </TabsPanel>
          )}
        </div>
      </ScrollArea>
    </Tabs>
  );
};

const notesOf = (build: SkillBuild | null): ReadonlyMap<string, string> =>
  new Map(
    (build === null ? [] : build.folders).flatMap(({ path, note }) =>
      note === null ? [] : [[path, note]],
    ),
  );

type SavedFilesProps = {
  notes: ReadonlyMap<string, string>;
  onOpen: () => void;
  organizationId: string;
  skillId: string;
  userId: string;
};

const SavedFiles = ({
  notes,
  onOpen,
  organizationId,
  skillId,
  userId,
}: SavedFilesProps) => {
  const tNew = useTranslations("knowledge.agentSkills.create");
  const view = queryView(
    useQuery(skillDetailOptions(organizationId, userId, skillId)),
  );
  useQueryViewError(view, "StellaSkillBuild:skill");
  switch (view.type) {
    case "pending":
    case "empty":
      return (
        <div className="w-full rounded-xl border p-2">
          <FileTreeRowPending nameClassName="w-16" />
        </div>
      );
    case "error":
      return (
        <SkillBuildLoadFailed
          onRetry={() => detached(view.retry(), "new-skill.retry-files")}
        />
      );
    case "items":
      return (
        <>
          {view.refetchError !== undefined && (
            <SkillBuildLoadFailed
              message={tNew("refreshFailed")}
              onRetry={() => detached(view.retry(), "new-skill.refresh-files")}
            />
          )}
          <SkillBuildFiles
            notes={notes}
            paths={view.items.resources.map(({ path }) => ({
              path,
              type: "file",
            }))}
            use={{ type: "saved", onOpen }}
          />
        </>
      );
    default:
      view satisfies never;
      return panic("Unhandled query view");
  }
};
