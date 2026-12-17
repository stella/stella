import { useState } from "react";

import { useMutation, useQueryClient } from "@tanstack/react-query";
import { useRouteContext } from "@tanstack/react-router";
import { useTranslations } from "use-intl";

import { Button } from "@stll/ui/button";
import { Form } from "@stll/ui/form";
import { RowsPanel, RowsSection } from "@stll/ui/rows";
import {
  Select,
  SelectItem,
  SelectPopup,
  SelectTrigger,
  SelectValue,
} from "@stll/ui/select";
import { Textarea } from "@stll/ui/textarea";
import { stellaToast } from "@stll/ui/toast";

import type { TranslationKey } from "@/i18n/types";
import { useAnalytics } from "@/lib/analytics/provider";
import { notifyUserError } from "@/lib/errors/user-toast";
import { useIdempotentSubmit } from "@/lib/idempotency/use-idempotent-submit";
import {
  createFirmMemory,
  createMemory as createMemoryRequest,
} from "@/lib/memory-api";
import { MEMORY_COMPOSER_CLASS } from "@/routes/_protected.settings/-components/account/memory/memory-panel.pending";
import { invalidateMemories } from "@/routes/_protected.settings/-queries/memories";
import type { MemoryScope } from "@/routes/_protected.settings/-queries/memories";

type MemoryKind =
  "preference" | "instruction" | "fact" | "decision" | "relationship";

type MemoryCreateFormProps =
  | { scope: "user"; workspaceId?: never }
  | { scope: "organization"; workspaceId?: never }
  | { scope: "workspace"; workspaceId: string };

const MEMORY_KIND_KEYS = {
  preference: "memory.kinds.preference",
  instruction: "memory.kinds.instruction",
  fact: "common.fact",
  decision: "memory.kinds.decision",
  relationship: "memory.kinds.relationship",
} as const satisfies Record<MemoryKind, TranslationKey>;

type MemoryToastKey = "createdToast" | "alreadyExistsToast" | "restoredToast";

// Matter-specific kinds may only live at workspace scope (DB CHECK),
// so user/firm creation is limited to the matter-agnostic kinds.
const KINDS_BY_SCOPE = {
  user: ["preference", "instruction"],
  organization: ["preference", "instruction"],
  workspace: ["preference", "instruction", "fact", "decision", "relationship"],
} as const satisfies Record<MemoryScope, readonly MemoryKind[]>;

export const MemoryCreateForm = (props: MemoryCreateFormProps) => {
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
  const [kind, setKind] = useState<MemoryKind>(kinds[0]);
  const [content, setContent] = useState("");

  const submitIntent = useIdempotentSubmit();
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
        ? await submitIntent.run({
            operation: "memories.create",
            body: {
              content: trimmed,
              kind,
              scope: props.scope,
              workspaceId: props.workspaceId,
            },
            send: createMemoryRequest,
          })
        : await submitIntent.run({
            operation: "memories.create",
            body: { content: trimmed, kind, scope: props.scope },
            send: createMemoryRequest,
          });
    },
    onSuccess: async (result) => {
      setContent("");
      setKind(kinds[0]);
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

  return (
    <RowsSection>
      <RowsPanel>
        <Form
          density="compact"
          onSubmit={(event) => {
            event.preventDefault();
            if (canSubmit) {
              createMemory.mutate();
            }
          }}
        >
          <div className={MEMORY_COMPOSER_CLASS}>
            <Select
              disabled={createMemory.isPending}
              onValueChange={(value) => {
                if (isMemoryKind(value)) {
                  setKind(value);
                }
              }}
              value={kind}
            >
              <SelectTrigger
                aria-label={commonT("type")}
                className="w-40 shrink-0 max-sm:w-full"
              >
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
            <Textarea
              aria-label={t("addPlaceholder")}
              disabled={createMemory.isPending}
              onChange={(event) => setContent(event.target.value)}
              placeholder={t("addPlaceholder")}
              size="sm"
              value={content}
            />
          </div>
          <Button
            className="self-start"
            disabled={!canSubmit}
            disabledReason={
              createMemory.isPending ? commonT("creating") : t("enterMemory")
            }
            loading={createMemory.isPending}
            size="sm"
            type="submit"
          >
            {commonT("add")}
          </Button>
        </Form>
      </RowsPanel>
    </RowsSection>
  );
};

const isMemoryKind = (value: unknown): value is MemoryKind =>
  value === "preference" ||
  value === "instruction" ||
  value === "fact" ||
  value === "decision" ||
  value === "relationship";
