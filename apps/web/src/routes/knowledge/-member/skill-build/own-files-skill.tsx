import { useMutation } from "@tanstack/react-query";
import { Result } from "better-result";
import { useTranslations } from "use-intl";

import { Button } from "@stll/ui/button";
import { openFilePicker } from "@stll/ui/file-picker";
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
import { ScrollArea } from "@stll/ui/scroll-area";
import { stellaToast } from "@stll/ui/toast";

import { FileDropZone } from "@/components/file-drop-zone";
import type { DroppedFileTree } from "@/hooks/external-file-drop.logic";
import { useFormatter } from "@/i18n/formatting-context";
import { api } from "@/lib/api";
import {
  invokeAppOnlyWrite,
  invokeCapability,
} from "@/lib/capabilities/capability-request";
import { type ChatThreadId, toChatThreadId } from "@/lib/chat-thread-ref";
import { unwrapApiResponse } from "@/lib/errors/api";
import { notifyUserError, notifyUserProblem } from "@/lib/errors/user-toast";
import { toSafeId } from "@/lib/safe-id";
import {
  type CreatedOwnSkill,
  type OwnFilesCheck,
  type OwnFilesForm,
  type OwnFilesPrefill,
  readOwnFiles,
  shownFields,
} from "@/routes/knowledge/-member/skill-build/own-files.logic";
import { SkillBuildFields } from "@/routes/knowledge/-member/skill-build/skill-build-fields";
import { SkillBuildLoadFailed } from "@/routes/knowledge/-member/skill-build/skill-build-load-failed";

/** What the file chooser offers: a skill pack or a bare markdown skill. */
const SKILL_PACK_ACCEPT = ".zip,.skill,.md,application/zip,text/markdown";

/** What stella does with finished files only when asked. */
const CHECK_COPY_KEY = {
  citations: {
    title: "checkCitations",
    description: "checkCitationsDescription",
  },
  research: {
    title: "researchLaw",
    description: "researchLawDescription",
  },
} as const satisfies Record<OwnFilesCheck, object>;

/** Names listed in the notice; the skill's files hold the rest. */
const NAMES_SHOWN = 5;

type OwnFilesSkillProps = {
  /** A chat of its own for the checks that were turned on. */
  createCheckThread: () => ChatThreadId;
  /** The skill is stored; `checks` run in `thread`, null when none is on. */
  onCreated: (
    skill: CreatedOwnSkill,
    run: { checks: readonly OwnFilesCheck[]; thread: ChatThreadId } | null,
  ) => void;
  form: OwnFilesForm;
  onFormChange: (update: (form: OwnFilesForm) => OwnFilesForm) => void;
  onLetStellaBuild: () => void;
  organizationId: string;
  /** What fields nobody touched hold. */
  prefill: OwnFilesPrefill;
  userId: string;
};

/** A skill from finished files: stored as they are, checked only on request. */
export const OwnFilesSkill = ({
  createCheckThread,
  form,
  onCreated,
  onFormChange,
  onLetStellaBuild,
  organizationId,
  prefill,
  userId,
}: OwnFilesSkillProps) => {
  const t = useTranslations();
  const tNew = useTranslations("knowledge.agentSkills.create");
  const format = useFormatter();
  const { checks, files, stored } = form;
  const { country, language } = shownFields(form, prefill);
  const change = (changed: Partial<OwnFilesForm>) =>
    onFormChange((current) => ({ ...current, ...changed }));

  const read = useMutation({
    mutationFn: async (tree: DroppedFileTree) => await readOwnFiles(tree),
    onSuccess: (result) => {
      if (Result.isError(result)) {
        notifyUserProblem(
          "expected",
          tNew(
            result.error.reason === "unreadable"
              ? "filesUnreadable"
              : "filesNotSkill",
          ),
        );
        return;
      }
      change({ files: result.value, stored: null });
    },
    onError: (error) => {
      notifyUserError(error, t("common.unexpectedError"));
    },
  });

  const create = useMutation({
    mutationFn: async ({ pack }: { pack: File }) => {
      const saved =
        stored ??
        (await invokeCapability("skills.upload", async (request) => {
          const { id, name, skippedFiles } = unwrapApiResponse(
            await api.skills.upload.post(
              { file: pack, scope: "private" },
              request,
            ),
          );
          return { skill: { id, name }, skippedFiles };
        }));
      change({ stored: saved });
      const { skill, skippedFiles } = saved;
      const thread = checks.length === 0 ? null : createCheckThread();
      const { build, names } = await invokeAppOnlyWrite(
        "skill-builds.create",
        async () =>
          unwrapApiResponse(
            await api["skill-builds"].post({
              mode: "own_files",
              skillId: toSafeId<"agentSkill">(skill.id),
              threadId: thread === null ? null : toSafeId<"chatThread">(thread),
              country,
              language,
            }),
          ),
      );
      return {
        names,
        run:
          thread === null
            ? null
            : {
                checks,
                // The first attempt's chat, when its answer never arrived.
                thread:
                  build.threadId === null
                    ? thread
                    : toChatThreadId(build.threadId),
              },
        skill,
        skippedFiles,
      };
    },
    onSuccess: ({ names, run, skill, skippedFiles }) => {
      if (skippedFiles.length > 0) {
        stellaToast.add({
          title: t("knowledge.agentSkills.skippedFiles", {
            count: skippedFiles.length,
          }),
          description: format.list(
            skippedFiles.slice(0, NAMES_SHOWN).map(({ path }) => path),
          ),
          type: "warning",
        });
      }
      if (names.status === "not_scanned") {
        stellaToast.add({ title: tNew("namesNotScanned"), type: "warning" });
      } else if (names.names.length > 0) {
        stellaToast.add({
          title: tNew("namesFound"),
          description: format.list(
            names.names.slice(0, NAMES_SHOWN).map(({ value }) => value),
          ),
          type: "warning",
        });
      }
      onCreated(skill, run);
    },
    onError: (error) => {
      notifyUserError(error, t("common.unexpectedError"));
    },
  });

  const busy = read.isPending || create.isPending;
  const readPicked = (picked: readonly File[]) =>
    read.mutate({
      directoryPaths: [],
      files: picked.map((file) => ({ file, pathSegments: [file.name] })),
    });

  const optionalCheck = (check: OwnFilesCheck): OptionalCheckProps => {
    const isOn = checks.includes(check);
    return {
      busy,
      check,
      isOn,
      onToggle: () =>
        change({
          checks: isOn
            ? checks.filter((other) => other !== check)
            : [...checks, check],
        }),
    };
  };

  return (
    <>
      <div className="border-b px-6 py-4">
        <div className="mx-auto flex w-full max-w-4xl flex-wrap items-center gap-4">
          <h1 className="text-foreground flex-1 text-xl font-semibold tracking-tight">
            {t("knowledge.agentSkills.newSkill")}
          </h1>
          <p className="text-muted-foreground text-sm">
            {tNew("privateDraft")}
          </p>
          <Button
            aria-busy={create.isPending || undefined}
            disabled={files === null || !files.hasEntryFile || busy}
            disabledReason={
              busy
                ? t("common.saving")
                : tNew(files === null ? "addFilesFirst" : "entryFileMissing")
            }
            onClick={() => {
              if (files !== null) {
                create.mutate({ pack: files.pack });
              }
            }}
            size="sm"
          >
            {tNew("createSkill")}
          </Button>
        </div>
      </div>
      <ScrollArea axis="vertical" className="min-h-0 flex-1">
        <div className="mx-auto flex w-full max-w-3xl flex-col items-start gap-5 px-6 py-6">
          <FileDropZone
            className="w-full"
            coverage="content"
            enabled={!busy}
            exceptionScope={{
              type: "handler",
              handlerId: "knowledge.own-files-skill.drop",
            }}
            label={tNew("dropFiles")}
            onDrop={readPicked}
            onDropTree={(tree) => read.mutate(tree)}
          >
            <ListGroup>
              <ListGroupHeader>
                <ListGroupHeading>
                  <ListGroupTitle>{tNew("yourFiles")}</ListGroupTitle>
                </ListGroupHeading>
                <ListGroupDescription>
                  {tNew("keptAsTheyAre")}
                </ListGroupDescription>
              </ListGroupHeader>
              <List>
                {files === null ? (
                  <ListItem layout="wrap">
                    <ListItemContent>
                      <ListItemDescription variant="paragraph">
                        {tNew("chooseFilesHint")}
                      </ListItemDescription>
                    </ListItemContent>
                    <ListItemActions>
                      <Button
                        aria-busy={read.isPending || undefined}
                        disabled={busy}
                        disabledReason={t("common.loading")}
                        onClick={() =>
                          openFilePicker({
                            accept: SKILL_PACK_ACCEPT,
                            onPick: readPicked,
                          })
                        }
                        size="sm"
                        variant="outline"
                      >
                        {tNew("chooseFiles")}
                      </Button>
                    </ListItemActions>
                  </ListItem>
                ) : (
                  <ListItem>
                    <ListItemStatus
                      tone={files.hasEntryFile ? "success" : "warning"}
                    />
                    <ListItemContent>
                      <ListItemTitle>
                        {files.type === "folder"
                          ? `${files.name}/`
                          : files.name}
                      </ListItemTitle>
                      <ListItemDescription>
                        {tNew(
                          files.hasEntryFile
                            ? "filesWithEntry"
                            : "filesWithoutEntry",
                          {
                            files: tNew("filesInFolders", {
                              files: t("workspaces.filesystem.fileCount", {
                                count: files.fileCount,
                              }),
                              folders: files.folderCount,
                            }),
                          },
                        )}
                      </ListItemDescription>
                    </ListItemContent>
                    <ListItemActions>
                      <Button
                        disabled={busy}
                        disabledReason={t("common.saving")}
                        onClick={() => change({ files: null, stored: null })}
                        size="sm"
                        variant="ghost"
                      >
                        {t("common.remove")}
                      </Button>
                    </ListItemActions>
                  </ListItem>
                )}
              </List>
            </ListGroup>
          </FileDropZone>
          {prefill.type === "error" && (
            <SkillBuildLoadFailed onRetry={prefill.onRetry} />
          )}
          <SkillBuildFields
            country={country ?? null}
            language={language ?? null}
            onCountryChange={(next) => change({ country: next })}
            onLanguageChange={(next) => change({ language: next })}
            organizationId={organizationId}
            userId={userId}
          />
          <ListGroup className="w-full">
            <ListGroupHeader>
              <ListGroupHeading>
                <ListGroupTitle>{tNew("optionalChecks")}</ListGroupTitle>
              </ListGroupHeading>
            </ListGroupHeader>
            <List>
              <OptionalCheck {...optionalCheck("citations")} />
              <OptionalCheck {...optionalCheck("research")} />
            </List>
          </ListGroup>
          <p className="text-muted-foreground text-sm text-pretty">
            {tNew("ownFilesNote", { notChecked: tNew("citationsNotChecked") })}
          </p>
          <Button
            className="-ms-3"
            disabled={busy}
            disabledReason={t("common.saving")}
            onClick={onLetStellaBuild}
            variant="link"
          >
            {tNew("letStellaBuild")}
          </Button>
        </div>
      </ScrollArea>
    </>
  );
};

type OptionalCheckProps = {
  busy: boolean;
  check: OwnFilesCheck;
  isOn: boolean;
  onToggle: () => void;
};

const OptionalCheck = ({ busy, check, isOn, onToggle }: OptionalCheckProps) => {
  const t = useTranslations();
  const tNew = useTranslations("knowledge.agentSkills.create");
  const copy = CHECK_COPY_KEY[check];
  return (
    <ListItem>
      <ListItemStatus tone={isOn ? "success" : "neutral"} />
      <ListItemContent>
        <ListItemTitle>{tNew(copy.title)}</ListItemTitle>
        <ListItemDescription variant="paragraph">
          {tNew(copy.description)}
        </ListItemDescription>
      </ListItemContent>
      <ListItemActions>
        <Button
          aria-label={tNew(isOn ? "turnOffCheck" : "turnOnCheck", {
            check: tNew(copy.title),
          })}
          disabled={busy}
          disabledReason={t("common.saving")}
          onClick={onToggle}
          size="sm"
          variant="outline"
        >
          {t(isOn ? "common.turnOff" : "common.turnOn")}
        </Button>
      </ListItemActions>
    </ListItem>
  );
};
