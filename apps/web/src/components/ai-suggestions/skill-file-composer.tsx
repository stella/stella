import { useState } from "react";

import { useQuery, useQueryClient } from "@tanstack/react-query";
import { Result } from "better-result";
import { useTranslations } from "use-intl";

import { API_VERSION_CONFLICT_ERROR_CODE } from "@stll/api-contract";
import { MarkdownHybridEditor } from "@stll/markdown-editor";
import { SKILL_FILE_NAME } from "@stll/skills/format";
import { Button } from "@stll/ui/button";
import { ComposerFrame } from "@stll/ui/composer-frame";
import {
  Dialog,
  DialogFooter,
  DialogHeader,
  DialogPanel,
  DialogPopup,
  DialogTitle,
} from "@stll/ui/dialog";
import { ScrollArea } from "@stll/ui/scroll-area";
import { Textarea } from "@stll/ui/textarea";
import { stellaToast } from "@stll/ui/toast";

import { ChatComposerActionButton } from "@/components/chat/chat-composer-action-button";
import { DockedComposer } from "@/components/chat/docked-composer";
import { useInspectorTabsStore } from "@/components/inspector/inspector-tabs-store";
import {
  adoptReviewedBody,
  matchesSkillBuffers,
} from "@/components/inspector/skill-history/skill-file-buffers";
import { useSkillEditAccess } from "@/components/inspector/skill-history/use-skill-edit-access";
import { acknowledgeSkillFile } from "@/components/inspector/skill-history/use-skill-writes";
import { isSafeMarkdownPreviewImageSrc } from "@/components/markdown-preview.logic";
import { useAIKeyGate } from "@/components/require-ai-key";
import { toEditorMarkdown } from "@/components/skill-body-markdown";
import { api } from "@/lib/api";
import type { WebApiRoutes } from "@/lib/api-contract";
import { useAuthenticatedUser } from "@/lib/authenticated-user-context";
import { invokeCapability } from "@/lib/capabilities/capability-request";
import { detached } from "@/lib/detached";
import { APIError, unwrapApiResponse } from "@/lib/errors/api";
import { notifyUserError } from "@/lib/errors/user-toast";
import { knowledgeKeys, skillDetailOptions } from "@/lib/knowledge/queries";
import { openIsolatedWindow } from "@/lib/open-isolated-window";
import { toSafeId } from "@/lib/safe-id";

export type SkillFileContext = {
  skillId: string;
  path: string;
  content: string;
  expectedUpdatedAt?: string | undefined;
};
type Preview =
  WebApiRoutes["skills"][":skillId"]["resources"]["rewrite"]["post"]["response"][200];
type Change = Preview["changes"][number];
type Review = { preview: Preview; before: Map<string, string> };

const describeChange = (change: Change, exists: boolean) => {
  if (change.to === null) {
    return "common.delete";
  }
  if (change.to !== change.path) {
    return "common.rename";
  }
  return exists ? "common.edit" : "common.add";
};

const FileDiff = ({
  change,
  before,
}: {
  change: Change;
  before: string | undefined;
}) => {
  const t = useTranslations();
  const { path, to, content } = change;
  return (
    <section className="flex flex-col gap-2">
      <h3 className="text-sm font-medium">
        {t(describeChange(change, before !== undefined))} <bdi>{path}</bdi>
        {to && to !== path && (
          <>
            {" "}
            → <bdi>{to}</bdi>
          </>
        )}
      </h3>
      <ScrollArea className="max-h-80 min-h-24">
        <MarkdownHybridEditor
          label={path}
          allowsImageSource={isSafeMarkdownPreviewImageSrc}
          onOpenLink={openIsolatedWindow}
          baseline={before ?? ""}
          markdown={content ?? ""}
          onMarkdownChange={() => undefined}
          readOnly
        />
      </ScrollArea>
    </section>
  );
};

const refreshTabs = (
  file: SkillFileContext,
  preview: Preview,
  updatedAt: string,
) => {
  const store = useInspectorTabsStore.getState();
  for (const tab of store.tabs) {
    if (tab.type !== "skill-resource" || tab.skillId !== file.skillId) {
      continue;
    }
    const path = tab.target === "body" ? SKILL_FILE_NAME : tab.resourcePath;
    const change = preview.changes.find((entry) => entry.path === path);
    if (!change) {
      if (tab.updatedAt === preview.updatedAt) {
        store.updateSkillResourceTabContent(tab.id, tab.content, updatedAt);
      }
      continue;
    }
    if (change.to !== path || change.content === null) {
      store.closeTab(tab.id);
    } else {
      store.updateSkillResourceTabContent(tab.id, change.content, updatedAt, {
        skillId: file.skillId,
      });
    }
  }
  const body = preview.changes.find(
    (change) => change.path === SKILL_FILE_NAME,
  );
  if (body?.content !== undefined && body.content !== null) {
    adoptReviewedBody(file.skillId, body.content, updatedAt);
  } else {
    acknowledgeSkillFile({
      skillId: file.skillId,
      expectedUpdatedAt: preview.updatedAt,
      updatedAt,
    });
  }
};

const runBusy = async (
  setBusy: (busy: boolean) => void,
  action: () => Promise<void>,
) => {
  setBusy(true);
  try {
    await action();
  } finally {
    setBusy(false);
  }
};

export const SkillFileComposer = ({ file }: { file: SkillFileContext }) => {
  const t = useTranslations();
  const label = t("knowledge.agentSkills.fileInstruction", { name: file.path });
  const { ensureAIAvailable } = useAIKeyGate();
  const user = useAuthenticatedUser();
  const { skillId, path } = file;
  const detailOptions = skillDetailOptions(
    user.activeOrganizationId,
    user.id,
    skillId,
  );
  const detail = useQuery(detailOptions);
  const data = detail.isSuccess ? detail.data : undefined;
  const client = useQueryClient();
  const editable = useSkillEditAccess(skillId) === "content";
  const [prompt, setPrompt] = useState("");
  const [busy, setBusy] = useState(false);
  const [review, setReview] = useState<Review | null>(null);
  const [conflict, setConflict] = useState(false);
  const resources = api.skills({
    skillId: toSafeId<"agentSkill">(skillId),
  }).resources;
  const report = (error: unknown) => {
    if (APIError.is(error) && error.code === API_VERSION_CONFLICT_ERROR_CODE) {
      setConflict(true);
      return;
    }
    notifyUserError(error, t("knowledge.agentSkills.fileChangeFailed"));
  };
  const request = async () => {
    if (!data || !prompt.trim() || busy) {
      return;
    }
    setConflict(false);
    await runBusy(setBusy, async () => {
      if (!(await ensureAIAvailable())) {
        return;
      }
      const before = new Map(
        data.resources.map((entry) => [entry.path, entry.content]),
      );
      before.set(SKILL_FILE_NAME, data.body);
      const original =
        path === SKILL_FILE_NAME
          ? toEditorMarkdown(data.body)
          : before.get(path);
      if (
        (file.expectedUpdatedAt !== undefined &&
          file.expectedUpdatedAt !== data.updatedAt) ||
        original !== file.content ||
        !matchesSkillBuffers(skillId, before, new Set([path]))
      ) {
        setConflict(true);
        return;
      }
      const result = await Result.tryPromise(async () =>
        invokeCapability("skills.resources.rewrite", async (options) =>
          unwrapApiResponse(
            await resources.rewrite.post(
              {
                path,
                prompt: prompt.trim(),
                preview: {
                  expectedUpdatedAt: data.updatedAt,
                },
              },
              options,
            ),
          ),
        ),
      );
      if (Result.isError(result)) {
        report(result.error.cause);
        return;
      }
      setReview({ before, preview: result.value });
    });
  };
  const accept = async () => {
    if (!editable || !review || busy) {
      return;
    }
    const { preview } = review;
    if (
      !matchesSkillBuffers(
        skillId,
        review.before,
        new Set(preview.changes.map((change) => change.path)),
      )
    ) {
      setConflict(true);
      return;
    }
    await runBusy(setBusy, async () => {
      const result = await Result.tryPromise(async () =>
        invokeCapability("skills.resources.changes.create", async (options) =>
          unwrapApiResponse(
            await resources.changes.post(
              {
                expectedUpdatedAt: preview.updatedAt,
                changes: preview.changes,
              },
              options,
            ),
          ),
        ),
      );
      if (Result.isError(result)) {
        report(result.error.cause);
        return;
      }
      refreshTabs(file, preview, result.value.updatedAt);
      setReview(null);
      setPrompt("");
      await Promise.all(
        [
          detailOptions.queryKey,
          knowledgeKeys.skills.revisions(
            user.activeOrganizationId,
            user.id,
            skillId,
          ),
        ].map(async (queryKey) => client.invalidateQueries({ queryKey })),
      );
      stellaToast.add({ type: "success", title: t("common.saved") });
    });
  };
  const send = () => detached(request(), "skill-files.preview");
  const canSend = !busy && Boolean(data && prompt.trim());
  const warning = conflict ? (
    <p
      role="alert"
      className="bg-background text-destructive rounded-md p-2 text-sm"
    >
      {t("errors.apiCodes.versionConflict")}
    </p>
  ) : null;
  const dismiss = () => {
    if (!busy) {
      setReview(null);
      setConflict(false);
    }
  };
  return (
    <>
      <DockedComposer
        chips={review ? null : warning}
        bar={
          <ComposerFrame
            empty={!prompt}
            ring="focus"
            stature="compact"
            surface="document"
            text={
              <Textarea
                aria-label={label}
                placeholder={label}
                value={prompt}
                rows={1}
                disabled={busy}
                onChange={(event) => setPrompt(event.currentTarget.value)}
                onKeyDown={(event) => {
                  if (
                    event.key === "Enter" &&
                    !event.shiftKey &&
                    !event.nativeEvent.isComposing
                  ) {
                    event.preventDefault();
                    send();
                  }
                }}
              />
            }
            trailing={
              <ChatComposerActionButton
                canSend={canSend}
                isGenerating={false}
                onSend={send}
                disabledReason={
                  busy ? t("common.preparing") : t("chat.sendPromptEmpty")
                }
              />
            }
          />
        }
      />
      {review && (
        <Dialog
          open
          onOpenChange={(open) => {
            if (!open) {
              dismiss();
            }
          }}
        >
          <DialogPopup className="sm:max-w-3xl" showCloseButton={!busy}>
            <DialogHeader>
              <DialogTitle>
                {t("knowledge.agentSkills.reviewFiles")}
              </DialogTitle>
              <p className="text-muted-foreground text-sm">{prompt}</p>
            </DialogHeader>
            <DialogPanel className="flex flex-col gap-4">
              {review.preview.changes.map((change) => (
                <FileDiff
                  key={change.path}
                  change={change}
                  before={review.before.get(change.path)}
                />
              ))}
              {warning}
              {!editable && (
                <p className="text-muted-foreground text-sm">
                  {t("knowledge.agentSkills.packageUnavailable")}
                </p>
              )}
            </DialogPanel>
            <DialogFooter>
              <Button
                variant="ghost"
                disabled={busy}
                disabledReason={t("common.saving")}
                onClick={dismiss}
              >
                {t("skillHistory.reject")}
              </Button>
              {editable ? (
                <Button
                  disabled={busy || conflict}
                  disabledReason={
                    conflict
                      ? t("errors.apiCodes.versionConflict")
                      : t("common.saving")
                  }
                  onClick={() => detached(accept(), "skill-files.accept")}
                >
                  {t("common.accept")}
                </Button>
              ) : (
                <Button
                  disabled
                  disabledReason={t("knowledge.agentSkills.packageUnavailable")}
                >
                  {t("knowledge.agentSkills.submitFiles")}
                </Button>
              )}
            </DialogFooter>
          </DialogPopup>
        </Dialog>
      )}
    </>
  );
};
