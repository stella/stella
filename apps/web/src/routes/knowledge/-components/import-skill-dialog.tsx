import { useState } from "react";

import { useMutation, useQueryClient } from "@tanstack/react-query";
import { useTranslations } from "use-intl";

import { isolatedText } from "@stll/api-contract/display-name";
import { BidiText } from "@stll/ui/bidi-text";
import { Button } from "@stll/ui/button";
import { Checkbox } from "@stll/ui/checkbox";
import { DecisionBar } from "@stll/ui/decision-bar";
import {
  Dialog,
  DialogClose,
  DialogFooter,
  DialogFormState,
  DialogHeader,
  DialogPanel,
  DialogPopup,
  DialogTitle,
} from "@stll/ui/dialog";
import { openFilePicker } from "@stll/ui/file-picker";
import { SearchIcon, UploadIcon } from "@stll/ui/icons";
import { Input } from "@stll/ui/input";
import { Label } from "@stll/ui/label";
import { Loader } from "@stll/ui/loader";
import { ScrollArea } from "@stll/ui/scroll-area";
import {
  Select,
  SelectItem,
  SelectPopup,
  SelectTrigger,
  SelectValue,
} from "@stll/ui/select";
import { stellaToast } from "@stll/ui/toast";
import { TruncatedText } from "@stll/ui/truncated-text";

import { FileDropZone } from "@/components/file-drop-zone";
import { useFormatter } from "@/i18n/formatting-context";
import type { TranslationKey } from "@/i18n/types";
import { api } from "@/lib/api";
import { invokeCapability } from "@/lib/capabilities/capability-request";
import { unwrapApiResponse } from "@/lib/errors/api";
import { notifyUserError, notifyUserProblem } from "@/lib/errors/user-toast";
import { submittedFileToken } from "@/lib/idempotency/submitted-files";
import { useIdempotentSubmit } from "@/lib/idempotency/use-idempotent-submit";
import type { IdempotentRequest } from "@/lib/idempotency/use-idempotent-submit";
import { resourceMutation } from "@/lib/workspace-realtime";

import {
  listSkippedImportFiles,
  nameSkippedFiles,
  pickSkillPackFile,
  summarizeSkillImportFailures,
} from "./import-skill-dialog.logic";
import type { SkippedImportFile } from "./import-skill-dialog.logic";
import type { SkillScope } from "./skill-availability.logic";

const MAX_SELECTED_SKILLS = 20;
/** What the file chooser offers: a skill pack or a bare markdown skill. */
const SKILL_PACK_ACCEPT = ".zip,.skill,.md,application/zip,text/markdown";

type DiscoverResponse = Awaited<
  ReturnType<(typeof api.skills)["discover-url"]["post"]>
>;

type SkillDiscovery = Exclude<
  NonNullable<Extract<DiscoverResponse, { data: unknown }>["data"]>,
  Response
>;

type ImportResponse = Awaited<
  ReturnType<(typeof api.skills)["import-urls"]["post"]>
>;

type SkillImportFailureCode = Exclude<
  NonNullable<Extract<ImportResponse, { data: unknown }>["data"]>,
  Response
>["failed"][number]["code"];

const SKILL_IMPORT_FAILURE_MESSAGE_KEY = {
  fetch_failed: "knowledge.agentSkills.importFailureFetch",
  install_failed: "common.unexpectedError",
  integrity_conflict: "knowledge.agentSkills.importFailureIntegrity",
  integrity_mismatch: "knowledge.agentSkills.importFailureIntegrity",
  name_conflict: "knowledge.agentSkills.importFailureNameConflict",
  source_changed: "knowledge.agentSkills.importFailureIntegrity",
  team_limit_reached: "knowledge.agentSkills.importFailureLimit",
  user_limit_reached: "knowledge.agentSkills.importFailureLimit",
} as const satisfies Record<SkillImportFailureCode, TranslationKey>;

type SkippedFileReason = Exclude<
  NonNullable<Extract<ImportResponse, { data: unknown }>["data"]>,
  Response
>["installed"][number]["skippedFiles"][number]["reason"];

const SKIPPED_FILE_REASON_MESSAGE_KEY = {
  "not-utf8-text": "knowledge.agentSkills.skippedReasonNotUtf8Text",
  "outside-skill-folder":
    "knowledge.agentSkills.skippedReasonOutsideSkillFolder",
  "unsupported-extension":
    "knowledge.agentSkills.skippedReasonUnsupportedExtension",
  "unsupported-folder": "knowledge.agentSkills.skippedReasonUnsupportedFolder",
} as const satisfies Record<SkippedFileReason, TranslationKey>;

/** Without the pack that was sent, picked again or not. */
const withoutPack = (packs: readonly File[], sent: File) =>
  packs.filter((pack) => submittedFileToken(pack) !== submittedFileToken(sent));

type ImportSkillDialogProps = {
  canManageTeam: boolean;
  onImported: () => void;
  onOpenChange: (open: boolean) => void;
  open: boolean;
};

export const ImportSkillDialog = (props: ImportSkillDialogProps) => {
  const [busy, setBusy] = useState(false);

  return (
    <Dialog
      onOpenChange={(open) => {
        if (open || !busy) {
          props.onOpenChange(open);
        }
      }}
      open={props.open}
    >
      {props.open ? (
        <ImportSkillDialogBody {...props} onBusyChange={setBusy} />
      ) : null}
    </Dialog>
  );
};

const ImportSkillDialogBody = ({
  canManageTeam,
  onBusyChange,
  onImported,
  onOpenChange,
}: ImportSkillDialogProps & { onBusyChange: (busy: boolean) => void }) => {
  const submit = useIdempotentSubmit();
  const format = useFormatter();
  const t = useTranslations();
  const tSkills = useTranslations("knowledge.agentSkills");
  const queryClient = useQueryClient();
  const [url, setUrl] = useState("");
  const [scope, setScope] = useState<SkillScope>("private");
  const [discovery, setDiscovery] = useState<SkillDiscovery | null>(null);
  const [selected, setSelected] = useState<Set<string>>(() => new Set());
  const [skippedFiles, setSkippedFiles] = useState<
    SkippedImportFile<SkippedFileReason>[]
  >([]);
  // Packs whose upload failed, of which the last is offered again.
  const [failedPacks, setFailedPacks] = useState<readonly File[]>([]);
  const failedPack = failedPacks.at(-1);

  const discover = useMutation({
    meta: { showsAhead: [] },
    onMutate: () => onBusyChange(true),
    onSettled: () => onBusyChange(false),
    mutationFn: async () => {
      const response = await api.skills["discover-url"].post({
        url: url.trim(),
      });
      return unwrapApiResponse(response);
    },
    onSuccess: (result) => {
      setDiscovery(result);
      setSelected(
        new Set(
          result.skills
            .slice(0, MAX_SELECTED_SKILLS)
            .map((skill) => skill.sourceUrl),
        ),
      );
    },
    onError: (error) => {
      notifyUserError(error, t("common.unexpectedError"));
    },
  });

  const importSkills = useMutation({
    meta: { showsAhead: [] },
    onMutate: () => onBusyChange(true),
    onSettled: () => onBusyChange(false),
    mutationFn: async (source: SkillDiscovery) => {
      const response = await api.skills["import-urls"].post({
        items: source.skills
          .filter((skill) => selected.has(skill.sourceUrl))
          .map((skill) => ({
            integrity: skill.integrity,
            sourceUrl: skill.sourceUrl,
          })),
        scope,
      });
      return unwrapApiResponse(response);
    },
    onSuccess: (result, source) => {
      if (result.installed.length > 0) {
        onImported();
      }
      const skipped = listSkippedImportFiles({
        installed: result.installed,
        skills: source.skills,
      });
      setSkippedFiles(skipped);
      if (result.failed.length === 0) {
        stellaToast.add({
          title: tSkills("importedSkills", {
            count: result.installed.length,
          }),
          type: "success",
        });
        if (skipped.length === 0) {
          onOpenChange(false);
          return;
        }
        // Keep the dialog open on the list of files the import left out.
        setDiscovery(null);
        setSelected(new Set());
        return;
      }

      const failedUrls = new Set(
        result.failed.map((failure) => failure.sourceUrl),
      );
      setDiscovery((current) =>
        current
          ? {
              ...current,
              skills: current.skills.filter((skill) =>
                failedUrls.has(skill.sourceUrl),
              ),
            }
          : null,
      );
      setSelected(failedUrls);
      stellaToast.add({
        title: tSkills("importPartial", {
          failed: format.number(result.failed.length),
          failedCount: result.failed.length,
          installed: format.number(result.installed.length),
          installedCount: result.installed.length,
        }),
        description: summarizeSkillImportFailures(
          result.failed,
          (failure) => t(SKILL_IMPORT_FAILURE_MESSAGE_KEY[failure.code]),
          t("common.unexpectedError"),
        ),
        type: "warning",
      });
    },
    onError: (error) => {
      notifyUserError(error, t("common.unexpectedError"));
    },
  });

  const storePack = resourceMutation({
    mutation: "uploadSkillPack",
    queryClient,
    scope: { type: "organization" },
    mutationFn: async ({
      body,
      replay,
    }: {
      body: { file: File; scope: typeof scope };
      replay: IdempotentRequest;
    }) =>
      await invokeCapability("skills.upload", async (request) =>
        unwrapApiResponse(
          await api.skills.upload.post(body, {
            ...request,
            headers: {
              "Idempotency-Key": replay.headers["Idempotency-Key"],
              ...request.headers,
            },
          }),
        ),
      ),
  });

  const uploadPack = useMutation({
    meta: { showsAhead: [] },
    onMutate: () => onBusyChange(true),
    onSettled: () => onBusyChange(false),
    mutationFn: async (file: File) =>
      await submit.run({
        operation: "skills.upload",
        body: { file, scope },
        send: async (body, replay) => await storePack({ body, replay }),
      }),
    onSuccess: (result, file) => {
      setFailedPacks((current) => withoutPack(current, file));
      onImported();
      stellaToast.add({
        title: tSkills("importedSkills", { count: 1 }),
        type: "success",
      });
      const skipped = nameSkippedFiles(result.name, result.skippedFiles);
      if (skipped.length === 0) {
        onOpenChange(false);
        return;
      }
      // Keep the dialog open on the list of files the pack left out.
      setDiscovery(null);
      setSelected(new Set());
      setSkippedFiles(skipped);
    },
    onError: (error, file) => {
      setFailedPacks((current) => [...withoutPack(current, file), file]);
      notifyUserError(error, t("common.unexpectedError"));
    },
  });

  const uploadFiles = (files: readonly File[]) => {
    const pack = pickSkillPackFile(files);
    if (pack === null) {
      notifyUserProblem("expected", tSkills("uploadHelp"));
      return;
    }
    setSkippedFiles([]);
    uploadPack.mutate(pack);
  };

  const updateUrl = (nextUrl: string) => {
    setUrl(nextUrl);
    setDiscovery(null);
    setSelected(new Set());
    setSkippedFiles([]);
  };

  const toggleSkill = (sourceUrl: string, checked: boolean) => {
    setSelected((current) => {
      const next = new Set(current);
      if (!checked) {
        next.delete(sourceUrl);
        return next;
      }
      if (next.size < MAX_SELECTED_SKILLS) {
        next.add(sourceUrl);
      }
      return next;
    });
  };

  const selectAll = () => {
    if (!discovery) {
      return;
    }
    setSelected(
      new Set(
        discovery.skills
          .slice(0, MAX_SELECTED_SKILLS)
          .map((skill) => skill.sourceUrl),
      ),
    );
  };

  const busy =
    discover.isPending || importSkills.isPending || uploadPack.isPending;

  return (
    <DialogPopup className="sm:max-w-2xl" showCloseButton={!busy}>
      <DialogFormState
        dirty={url !== "" || scope !== "private" || discovery !== null}
        onDiscard={() => {
          setUrl("");
          setScope("private");
          setDiscovery(null);
          setSelected(new Set());
        }}
      />
      <DialogHeader>
        <DialogTitle>{tSkills("importTitle")}</DialogTitle>
        <p className="text-muted-foreground text-sm">{tSkills("importHelp")}</p>
      </DialogHeader>

      <FileDropZone
        coverage="content"
        enabled={!busy}
        exceptionScope={{
          type: "handler",
          handlerId: "knowledge.skill-import.drop",
        }}
        label={tSkills("dropPack")}
        onDrop={uploadFiles}
      >
        <DialogPanel className="flex flex-col gap-4">
          <div className="flex flex-col gap-2 sm:flex-row">
            <Input
              aria-label={tSkills("importSkill")}
              className="min-h-11 flex-1 sm:min-h-0"
              dir="ltr"
              disabled={busy}
              onChange={(event) => updateUrl(event.target.value)}
              onKeyDown={(event) => {
                if (
                  event.key === "Enter" &&
                  url.trim().length > 0 &&
                  !discover.isPending
                ) {
                  discover.mutate();
                }
              }}
              placeholder={tSkills("urlPlaceholder")}
              type="url"
              value={url}
            />
            <Button
              className="min-h-11 w-full sm:min-h-0 sm:w-auto"
              disabled={url.trim().length === 0 || busy}
              disabledReason={busy ? t("common.loading") : t("common.enterUrl")}
              enterSends={url.trim().length > 0}
              onClick={() => discover.mutate()}
              type="button"
              variant="outline"
            >
              {discover.isPending ? (
                <Loader
                  className="size-4"
                  label={t("common.loading")}
                  size="sm"
                />
              ) : (
                <SearchIcon className="size-4" />
              )}
              {tSkills("discoverSkills")}
            </Button>
          </div>

          <div className="flex flex-col gap-2 sm:flex-row sm:items-center">
            <Button
              aria-busy={uploadPack.isPending || undefined}
              className="min-h-11 w-full sm:min-h-0 sm:w-auto"
              disabled={busy}
              disabledReason={t("common.loading")}
              onClick={() =>
                openFilePicker({
                  accept: SKILL_PACK_ACCEPT,
                  onPick: uploadFiles,
                })
              }
              type="button"
              variant="outline"
            >
              {uploadPack.isPending ? (
                <Loader
                  className="size-4"
                  label={t("common.loading")}
                  size="sm"
                />
              ) : (
                <UploadIcon className="size-4" />
              )}
              {tSkills("uploadPack")}
            </Button>
            <p className="text-muted-foreground text-xs">
              {tSkills("uploadHelp")}
            </p>
          </div>

          {failedPack !== undefined && !uploadPack.isPending && (
            <div className="flex items-center gap-2">
              <TruncatedText className="flex-1 text-sm" dir="auto">
                {failedPack.name}
              </TruncatedText>
              <Button
                aria-label={`${t("common.retry")}: ${failedPack.name}`}
                className="min-h-11 sm:min-h-0"
                disabled={busy}
                disabledReason={t("common.loading")}
                onClick={() => uploadPack.mutate(failedPack)}
                type="button"
                variant="outline"
              >
                {t("common.retry")}
              </Button>
            </div>
          )}

          {canManageTeam && (
            <div className="flex items-center justify-end gap-2">
              <Label htmlFor="import-skill-scope" variant="muted">
                <span className="font-normal">
                  {t("knowledge.skills.form.scope")}
                </span>
              </Label>
              <Select
                disabled={busy}
                onValueChange={(value) => {
                  if (value === "team" || value === "private") {
                    setScope(value);
                  }
                }}
                value={scope}
              >
                <SelectTrigger
                  className="w-fit min-w-44"
                  id="import-skill-scope"
                >
                  <SelectValue />
                </SelectTrigger>
                <SelectPopup>
                  <SelectItem value="private">
                    {t("knowledge.skills.form.scopePrivate")}
                  </SelectItem>
                  <SelectItem value="team">
                    {t("knowledge.agentSkills.settingsPage.whoTeam")}
                  </SelectItem>
                </SelectPopup>
              </Select>
            </div>
          )}

          {discovery && discovery.skills.length === 0 && (
            <div className="flex flex-col gap-2 py-4">
              <p className="text-muted-foreground text-sm">
                {tSkills("discoveryEmpty")}
              </p>
              {discovery.invalidSkillCount > 0 && (
                <p className="text-muted-foreground text-xs">
                  {tSkills("discoverySkippedInvalid", {
                    count: discovery.invalidSkillCount,
                  })}
                </p>
              )}
            </div>
          )}

          {discovery && discovery.skills.length > 0 && (
            <>
              <div className="flex items-center justify-between gap-3">
                <p className="text-muted-foreground text-xs font-medium">
                  {tSkills("discoveredSkills", {
                    count: discovery.skills.length,
                  })}
                </p>
                {selected.size <
                  Math.min(discovery.skills.length, MAX_SELECTED_SKILLS) && (
                  <Button
                    disabled={busy}
                    disabledReason={t("common.loading")}
                    onClick={selectAll}
                    size="xs"
                    type="button"
                    variant="ghost"
                  >
                    {t("common.selectAll")}
                  </Button>
                )}
              </div>

              {discovery.skills.length > MAX_SELECTED_SKILLS && (
                <p className="text-muted-foreground text-xs">
                  {tSkills("selectionLimit", {
                    count: MAX_SELECTED_SKILLS,
                  })}
                </p>
              )}

              <div className="border-border flex max-h-80 flex-col overflow-y-auto rounded-lg border p-1">
                {discovery.skills.map((skill, index) => {
                  const checked = selected.has(skill.sourceUrl);
                  const checkboxId = `import-skill-${index}`;
                  const selectionFull =
                    selected.size >= MAX_SELECTED_SKILLS && !checked;
                  return (
                    <Label
                      className="items-start"
                      htmlFor={checkboxId}
                      key={skill.sourceUrl}
                      variant="choice"
                    >
                      <Checkbox
                        checked={checked}
                        className="mt-0.5"
                        disabled={busy || selectionFull}
                        id={checkboxId}
                        onCheckedChange={(next) =>
                          toggleSkill(skill.sourceUrl, next)
                        }
                      />
                      <span className="flex min-w-0 flex-1 flex-col gap-1">
                        <span className="text-foreground text-sm font-medium">
                          <bdi>{skill.name}</bdi>
                        </span>
                        <BidiText
                          as="span"
                          className="text-muted-foreground text-sm"
                        >
                          {skill.description}
                        </BidiText>
                        <span className="text-muted-foreground flex flex-wrap items-center gap-x-2 text-xs">
                          {skill.path && (
                            <code dir="ltr">
                              <bdi dir="ltr">{skill.path}</bdi>
                            </code>
                          )}
                          {skill.version && (
                            <span>
                              {tSkills("version", {
                                version: isolatedText(skill.version),
                              })}
                            </span>
                          )}
                          {skill.license && (
                            <span>
                              {tSkills("license", {
                                license: isolatedText(skill.license),
                              })}
                            </span>
                          )}
                        </span>
                      </span>
                    </Label>
                  );
                })}
              </div>

              {discovery.invalidSkillCount > 0 && (
                <p className="text-muted-foreground text-xs">
                  {tSkills("discoverySkippedInvalid", {
                    count: discovery.invalidSkillCount,
                  })}
                </p>
              )}
            </>
          )}
          {skippedFiles.length > 0 && (
            <div className="flex flex-col gap-2">
              <p className="text-muted-foreground text-xs font-medium">
                {tSkills("skippedFiles", { count: skippedFiles.length })}
              </p>
              <div className="border-border overflow-hidden rounded-lg border">
                <ScrollArea className="max-h-60">
                  <ul className="flex flex-col">
                    {skippedFiles.map((file) => (
                      <li
                        className="flex flex-wrap items-baseline gap-x-2 px-3 py-2 text-xs"
                        key={`${file.skillName} ${file.path}`}
                      >
                        <span className="text-foreground font-medium">
                          <bdi>{file.skillName}</bdi>
                        </span>
                        <code dir="ltr">
                          <bdi dir="ltr">{file.path}</bdi>
                        </code>
                        <span className="text-muted-foreground">
                          {t(SKIPPED_FILE_REASON_MESSAGE_KEY[file.reason])}
                        </span>
                      </li>
                    ))}
                  </ul>
                </ScrollArea>
              </div>
            </div>
          )}
        </DialogPanel>
      </FileDropZone>

      <DialogFooter>
        <DecisionBar
          footer
          cancel={
            <DialogClose
              render={
                <Button
                  disabled={busy}
                  disabledReason={t("common.loading")}
                  variant="outline"
                />
              }
            >
              {skippedFiles.length > 0 && discovery === null
                ? t("common.done")
                : t("common.cancel")}
            </DialogClose>
          }
          main={
            discovery &&
            discovery.skills.length > 0 && (
              <Button
                aria-busy={importSkills.isPending || undefined}
                disabled={selected.size === 0 || busy}
                disabledReason={
                  busy
                    ? t("common.loading")
                    : t("knowledge.agentSkills.selectSkillToImport")
                }
                onClick={() => importSkills.mutate(discovery)}
                type="button"
              >
                {importSkills.isPending && (
                  <Loader
                    className="size-4"
                    label={t("common.loading")}
                    size="sm"
                  />
                )}
                {tSkills("importSelected", {
                  count: format.number(selected.size),
                })}
              </Button>
            )
          }
        />
      </DialogFooter>
    </DialogPopup>
  );
};
