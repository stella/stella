import { useRef } from "react";

import { useMutation, useQueryClient } from "@tanstack/react-query";
import { useRouteContext } from "@tanstack/react-router";
import { useTranslations } from "use-intl";

import { MEMORY_CONTENT_MAX_CHARS } from "@stll/api-contract/memory-search";
import { Button } from "@stll/ui/button";
import { FlutedGlass } from "@stll/ui/fluted-glass";
import { Form } from "@stll/ui/form";
import { PlusIcon } from "@stll/ui/icons";
import {
  Select,
  SelectItem,
  SelectPopup,
  SelectTrigger,
  SelectValue,
} from "@stll/ui/select";
import { SettingsPanel, SettingsSection } from "@stll/ui/settings";
import { Textarea } from "@stll/ui/textarea";
import { stellaToast } from "@stll/ui/toast";

import { EmptyScreenShell } from "@/components/empty-screen";
import { MEMORY_KIND_KEYS } from "@/lib/account/memory-kind-keys";
import { useAnalytics } from "@/lib/analytics/provider";
import { notifyUserError } from "@/lib/errors/user-toast";
import {
  createFirmMemory,
  createMemory as createMemoryRequest,
} from "@/lib/memory-api";
import { useMemoryDraft } from "@/routes/_protected.settings/-components/account/memory/memory-drafts";
import { invalidateMemories } from "@/routes/_protected.settings/-queries/memories";
import type { MemoryScope } from "@/routes/_protected.settings/-queries/memories";

type MemoryKind =
  "preference" | "instruction" | "fact" | "decision" | "relationship";

type MemoryCreateFormProps =
  | { scope: "user"; workspaceId?: never }
  | { scope: "organization"; workspaceId?: never }
  | { scope: "workspace"; workspaceId: string };

type MemoryToastKey = "createdToast" | "alreadyExistsToast" | "restoredToast";

// Matter-specific kinds may only live at workspace scope (DB CHECK),
// so user/firm creation is limited to the matter-agnostic kinds.
const KINDS_BY_SCOPE = {
  user: ["preference", "instruction"],
  organization: ["preference", "instruction"],
  workspace: ["preference", "instruction", "fact", "decision", "relationship"],
} as const satisfies Record<MemoryScope, readonly MemoryKind[]>;

export const MemoryCreateForm = (
  props: MemoryCreateFormProps & { examples?: boolean },
) => {
  const editor = useRef<HTMLTextAreaElement>(null);
  const { scope } = props;
  const t = useTranslations("memory");
  const tRoot = useTranslations();
  const commonT = useTranslations("common");
  const tErrors = useTranslations("errors");
  const analytics = useAnalytics();
  const queryClient = useQueryClient();
  const activeOrganizationId = useRouteContext({
    from: "/_protected",
    select: (ctx) => ctx.user.activeOrganizationId,
  });

  const kinds = KINDS_BY_SCOPE[scope];
  const { draft, write, clear } = useMemoryDraft(
    `create:${scope}:${props.workspaceId ?? ""}`,
  );
  const kind = draft?.kind ?? kinds[0];
  const content = draft?.content ?? "";
  const setContent = (value: string) => write({ content: value, kind });

  const createMemory = useMutation({
    mutationFn: async () => {
      const trimmed = content.trim();
      if (scope === "organization") {
        return await createFirmMemory({
          kind: kind === "preference" ? "preference" : "instruction",
          content: trimmed,
        });
      }

      return props.scope === "workspace"
        ? await createMemoryRequest({
            content: trimmed,
            kind,
            scope: props.scope,
            workspaceId: props.workspaceId,
          })
        : await createMemoryRequest({
            content: trimmed,
            kind,
            scope: props.scope,
          });
    },
    onSuccess: async (result) => {
      clear();
      await invalidateMemories(queryClient, activeOrganizationId);
      let toastKey: MemoryToastKey = "createdToast";
      if (result.type === "existing") {
        toastKey = "alreadyExistsToast";
      }
      if (result.type === "reactivated") {
        toastKey = "restoredToast";
      }
      stellaToast.add({ title: t(toastKey), type: "success" });
    },
    onError: (error: unknown) => {
      analytics.captureError(error, {
        fingerprintKey: "MemoryCreateForm:failure",
        scope: { type: "handler", handlerId: "MemoryCreateForm:failure" },
      });
      notifyUserError(error, tErrors("actionFailed"));
    },
  });

  const canSubmit = content.trim().length > 0 && !createMemory.isPending;

  const writing = content.length > 0;
  return (
    <div className="flex flex-col gap-4">
      {props.examples && !writing && (
        <EmptyScreenShell
          compactExampleLabel={t("examples")}
          description={t("intro")}
          preview={
            <>
              <FlutedGlass />
              <div className="bg-card relative mx-auto max-w-md divide-y rounded-xl px-3 shadow-md">
                {[t("exampleEmail"), t("exampleDate")].map((example) => (
                  <Button
                    key={example}
                    type="button"
                    variant="ghost"
                    size="inline"
                    className="block w-full"
                    onClick={() => {
                      setContent(example);
                      editor.current?.focus();
                    }}
                  >
                    <span className="flex w-full items-center justify-between gap-3 py-4 text-start text-sm">
                      <span>{example}</span>
                      <PlusIcon
                        aria-hidden="true"
                        className="size-4 shrink-0"
                      />
                    </span>
                  </Button>
                ))}
              </div>
            </>
          }
        >
          {null}
        </EmptyScreenShell>
      )}
      <SettingsSection>
        <SettingsPanel>
          <Form
            density="compact"
            onSubmit={(event) => {
              event.preventDefault();
              if (canSubmit) {
                createMemory.mutate();
              }
            }}
          >
            <div className="flex items-start gap-2">
              {!writing && (
                <PlusIcon
                  aria-hidden="true"
                  className="text-muted-foreground mt-1 size-4 shrink-0"
                />
              )}
              <Textarea
                ref={editor}
                rows={1}
                maxRows={12}
                maxLength={MEMORY_CONTENT_MAX_CHARS}
                inline
                aria-label={t("addPlaceholder")}
                disabled={createMemory.isPending}
                onChange={(event) => setContent(event.target.value)}
                placeholder={t("addPlaceholder")}
                value={content}
                onKeyDown={(event) => {
                  if (
                    event.key === "Enter" &&
                    !event.shiftKey &&
                    !event.nativeEvent.isComposing
                  ) {
                    event.preventDefault();
                    if (canSubmit) {
                      event.currentTarget.form?.requestSubmit();
                    }
                  }
                }}
              />
            </div>
            {writing && (
              <>
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <Select
                    disabled={createMemory.isPending}
                    onValueChange={(value) => {
                      if (isMemoryKind(value)) {
                        write({ content, kind: value });
                      }
                    }}
                    value={kind}
                  >
                    <SelectTrigger aria-label={commonT("type")} size="sm">
                      <SelectValue />
                    </SelectTrigger>
                    <SelectPopup>
                      {kinds.map((option) => (
                        <SelectItem key={option} value={option}>
                          {tRoot(MEMORY_KIND_KEYS[option])}
                        </SelectItem>
                      ))}
                    </SelectPopup>
                  </Select>

                  <div className="ms-auto flex items-center gap-2">
                    <Button
                      type="button"
                      variant="ghost"
                      size="sm"
                      disabled={createMemory.isPending}
                      disabledReason={commonT("saving")}
                      onClick={clear}
                    >
                      {commonT("cancel")}
                    </Button>
                    <Button
                      type="submit"
                      size="sm"
                      disabled={!canSubmit}
                      disabledReason={
                        createMemory.isPending
                          ? commonT("saving")
                          : t("enterMemory")
                      }
                      loading={createMemory.isPending}
                    >
                      {commonT("save")}
                    </Button>
                  </div>
                </div>
                {scope === "organization" && kind === "instruction" && (
                  <p className="text-muted-foreground text-sm">
                    {t("firmInstruction")}
                  </p>
                )}
              </>
            )}
          </Form>
        </SettingsPanel>
      </SettingsSection>
    </div>
  );
};

const isMemoryKind = (value: unknown): value is MemoryKind =>
  value === "preference" ||
  value === "instruction" ||
  value === "fact" ||
  value === "decision" ||
  value === "relationship";
