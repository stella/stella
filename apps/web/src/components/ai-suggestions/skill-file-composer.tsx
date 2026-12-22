import { useState } from "react";

import { useQuery, useQueryClient } from "@tanstack/react-query";
import { Result } from "better-result";
import { useTranslations } from "use-intl";

import {
  API_VERSION_CONFLICT_ERROR_CODE,
  type SkillState,
} from "@stll/api-contract";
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
import { AiActionIcon } from "@stll/ui/icons";
import { Loader } from "@stll/ui/loader";
import { Textarea } from "@stll/ui/textarea";
import { stellaToast } from "@stll/ui/toast";

import { publishPageComposerHeight } from "@/components/ai-suggestions/composer-geometry";
import { ChatComposerActionButton } from "@/components/chat/chat-composer-action-button";
import { DockedComposer } from "@/components/chat/docked-composer";
import { useInspectorTabsStore } from "@/components/inspector/inspector-tabs-store";
import {
  adoptReviewedBody,
  matchesSkillBuffers,
} from "@/components/inspector/skill-history/skill-file-buffers";
import { useSkillEditAccess } from "@/components/inspector/skill-history/use-skill-edit-access";
import { acknowledgeSkillFile } from "@/components/inspector/skill-history/use-skill-writes";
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
import { toSafeId } from "@/lib/safe-id";
import { createUuid } from "@/lib/uuid";

import {
  type ProposedFile,
  proposedFiles,
  SkillFileChanges,
} from "./skill-file-changes";

export type SkillFileContext = {
  skillId: string;
  path: string;
  content: string;
  expectedUpdatedAt?: string | undefined;
  /** The copy of the skill `content` comes from. */
  state: SkillState;
  /** A change the box offers to propose by itself, while nothing is typed. */
  suggestion?:
    | {
        label: string;
        pending: boolean;
        pendingLabel: string;
        run: () => void;
      }
    | undefined;
};
type Preview =
  WebApiRoutes["skills"][":skillId"]["resources"]["rewrite"]["post"]["response"][200];
type Review = {
  before: Map<string, string>;
  files: ProposedFile[];
  /** Tells this answer's texts from those of any other. */
  id: string;
  preview: Preview;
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

const SuggestionButton = ({
  suggestion: { label, pending, pendingLabel, run },
}: {
  suggestion: NonNullable<SkillFileContext["suggestion"]>;
}) => (
  <Button
    disabled={pending}
    disabledReason={pendingLabel}
    onClick={run}
    size="xs"
    variant="ghost"
  >
    {pending ? (
      <Loader size="sm" variant="decorative" />
    ) : (
      <AiActionIcon className="size-3.5" />
    )}
    {pending ? pendingLabel : label}
  </Button>
);

export const SkillFileComposer = ({ file }: { file: SkillFileContext }) => {
  const t = useTranslations();
  const label = t("knowledge.agentSkills.fileInstruction", { name: file.path });
  const { ensureAIAvailable } = useAIKeyGate();
  const user = useAuthenticatedUser();
  const { skillId, path, state } = file;
  const detailOptions = skillDetailOptions(
    user.activeOrganizationId,
    user.id,
    skillId,
    state,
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
                  state,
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
      setReview({
        before,
        files: proposedFiles(result.value.changes, before),
        id: createUuid(),
        preview: result.value,
      });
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
            ref={publishPageComposerHeight}
            ring="focus"
            stature="compact"
            surface="document"
            text={
              <Textarea
                appearance="composer"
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
              <>
                {file.suggestion !== undefined &&
                  (!prompt || file.suggestion.pending) && (
                    <SuggestionButton suggestion={file.suggestion} />
                  )}
                <ChatComposerActionButton
                  canSend={canSend}
                  isGenerating={false}
                  onSend={send}
                  disabledReason={
                    busy ? t("common.preparing") : t("chat.sendPromptEmpty")
                  }
                />
              </>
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
          <DialogPopup className="sm:max-w-5xl" showCloseButton={!busy}>
            <DialogHeader>
              <DialogTitle>
                {t("knowledge.agentSkills.reviewFiles")}
              </DialogTitle>
              <p className="text-muted-foreground text-sm">{prompt}</p>
            </DialogHeader>
            <DialogPanel className="flex flex-col gap-4">
              <SkillFileChanges files={review.files} reviewId={review.id} />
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
