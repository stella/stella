import { useState } from "react";

import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useTranslations } from "use-intl";

import { DEFAULT_VARCHAR_MAX_LENGTH } from "@stll/api-contract/limits";
import { Button } from "@stll/ui/button";
import { DecisionBar } from "@stll/ui/decision-bar";
import {
  Dialog,
  DIALOG_MOBILE_LAYOUT,
  DialogClose,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogPopup,
  DialogTitle,
} from "@stll/ui/dialog";
import { Field, FieldLabel } from "@stll/ui/field";
import { Form } from "@stll/ui/form";
import { Input } from "@stll/ui/input";
import { Skeleton } from "@stll/ui/skeleton";
import { stellaToast } from "@stll/ui/toast";

import {
  BlockingFields,
  useBlockingSubmission,
} from "@/components/blocking-form";
import { StyleSetEditorControls } from "@/features/style-sets/style-set-editor-controls";
import type {
  StyleSetEditorSettings,
  StyleSetEditorTarget,
} from "@/features/style-sets/style-set-editor-types";
import { StyleSetPreview } from "@/features/style-sets/style-set-preview";
import {
  stellaStyleEditorOptions,
  styleSetEditorOptions,
} from "@/features/style-sets/style-set-queries";
import { getAnalytics } from "@/lib/analytics/provider";
import { api } from "@/lib/api";
import { useAuthenticatedUser } from "@/lib/authenticated-user-context";
import { invokeCapability } from "@/lib/capabilities/capability-request";
import { unwrapApiResponse } from "@/lib/errors/api";
import { notifyUserError } from "@/lib/errors/user-toast";
import { useIdempotentSubmit } from "@/lib/idempotency/use-idempotent-submit";
import { queryView } from "@/lib/query-view.logic";
import { toSafeId } from "@/lib/safe-id";
import { useQueryViewError } from "@/lib/use-query-view";
import { resourceMutation } from "@/lib/workspace-realtime";

type StyleSetEditorDialogProps = {
  target: StyleSetEditorTarget;
  onOpenChange: (open: boolean) => void;
};

export const StyleSetEditorDialog = ({
  target,
  onOpenChange,
}: StyleSetEditorDialogProps) => {
  const organizationId = useAuthenticatedUser().activeOrganizationId;

  return (
    <Dialog onOpenChange={onOpenChange} open>
      <DialogPopup
        className="h-[calc(100dvh-2rem)] max-w-6xl"
        mobileLayout={DIALOG_MOBILE_LAYOUT.centered}
      >
        {target.type === "stella" ? (
          <StellaStyleEditorLoader
            onOpenChange={onOpenChange}
            organizationId={organizationId}
          />
        ) : (
          <SavedStyleEditorLoader
            onOpenChange={onOpenChange}
            organizationId={organizationId}
            styleSetId={target.styleSetId}
          />
        )}
      </DialogPopup>
    </Dialog>
  );
};

const StellaStyleEditorLoader = ({
  organizationId,
  onOpenChange,
}: Omit<StyleSetEditorDialogProps, "target"> & {
  organizationId: string;
}) => {
  const query = useQuery(stellaStyleEditorOptions(organizationId));
  const view = queryView(query);
  useQueryViewError(view, "StellaStyleEditorLoader:editor");
  if (view.type === "pending") {
    return <StyleSetEditorSkeleton target="stella" />;
  }
  if (view.type !== "items") {
    return <StyleSetEditorError target="stella" />;
  }
  return (
    <LoadedStyleSetEditor
      key={organizationId}
      snapshot={{
        name: "",
        settings: view.items.settings,
        saveTarget: { type: "stella" },
      }}
      onOpenChange={onOpenChange}
      organizationId={organizationId}
    />
  );
};

const SavedStyleEditorLoader = ({
  organizationId,
  styleSetId,
  onOpenChange,
}: Omit<StyleSetEditorDialogProps, "target"> & {
  organizationId: string;
  styleSetId: string;
}) => {
  const query = useQuery(styleSetEditorOptions({ organizationId, styleSetId }));
  const view = queryView(query);
  useQueryViewError(view, "SavedStyleEditorLoader:editor");
  if (view.type === "pending") {
    return <StyleSetEditorSkeleton target="saved" />;
  }
  if (view.type !== "items") {
    return <StyleSetEditorError target="saved" />;
  }
  const expectedUpdatedAt = new Date(view.items.updatedAt).toISOString();
  return (
    <LoadedStyleSetEditor
      key={JSON.stringify([organizationId, styleSetId])}
      onOpenChange={onOpenChange}
      organizationId={organizationId}
      snapshot={{
        name: view.items.name,
        settings: view.items.settings,
        saveTarget: { type: "saved", styleSetId, expectedUpdatedAt },
      }}
    />
  );
};

type EditorSaveTarget =
  | { type: "stella" }
  | {
      type: "saved";
      styleSetId: string;
      expectedUpdatedAt: string;
    };

type StyleDraft = {
  name: string;
  settings: StyleSetEditorSettings;
  saveTarget: EditorSaveTarget;
};

type EditorCreate = Pick<StyleDraft, "name" | "settings">;
type EditorUpdate = EditorCreate & {
  styleSetId: string;
  expectedUpdatedAt: string;
};

type LoadedStyleSetEditorProps = Omit<StyleSetEditorDialogProps, "target"> & {
  snapshot: StyleDraft;
  organizationId: string;
};

const LoadedStyleSetEditor = ({
  snapshot,
  organizationId,
  onOpenChange,
}: LoadedStyleSetEditorProps) => {
  const idempotentSubmit = useIdempotentSubmit();
  const t = useTranslations();
  const queryClient = useQueryClient();
  // The first edit pins the whole snapshot, including its write precondition.
  const [draft, setDraft] = useState<StyleDraft | null>(null);
  const current = draft ?? snapshot;
  const { name, settings, saveTarget } = current;

  const createFromEditor = resourceMutation({
    mutation: "createStyleSetFromEditor",
    queryClient,
    scope: { type: "organization" },
    mutationFn: async (input: EditorCreate) =>
      unwrapApiResponse(
        await idempotentSubmit.run({
          operation: 'api["style-sets"].editor',
          body: input,
          send: async (body, replay) =>
            await invokeCapability(
              "style-sets.from-editor.create",
              async (request) =>
                api["style-sets"].editor.put(body, {
                  ...request,
                  headers: {
                    "Idempotency-Key": replay.headers["Idempotency-Key"],
                    ...request.headers,
                  },
                }),
            ),
        }),
      ),
  });
  const updateFromEditor = resourceMutation({
    mutation: "updateStyleSetFromEditor",
    queryClient,
    scope: { type: "organization" },
    mutationFn: async ({ styleSetId, ...body }: EditorUpdate) =>
      unwrapApiResponse(
        await invokeCapability(
          "style-sets.from-editor.update",
          async (request) =>
            api["style-sets"]({
              styleSetId: toSafeId<"styleSet">(styleSetId),
            }).editor.post(body, request),
        ),
      ),
  });

  const save = async () => {
    const normalizedName = name.trim();
    if (normalizedName === "") {
      return;
    }
    if (saveTarget.type === "stella") {
      await createFromEditor({ name: normalizedName, settings });
    } else {
      await updateFromEditor({
        styleSetId: saveTarget.styleSetId,
        name: normalizedName,
        expectedUpdatedAt: saveTarget.expectedUpdatedAt,
        settings,
      });
    }
    stellaToast.add({
      type: "success",
      title: t("styleSets.editor.saved"),
    });
    onOpenChange(false);
  };

  const { pending: saving, submit } = useBlockingSubmission({
    onSubmit: async () =>
      await save().catch((error: unknown) => {
        getAnalytics().captureError(error, {
          fingerprintKey: "LoadedStyleSetEditor.handleSubmit:failure",
          scope: {
            type: "handler",
            handlerId: "LoadedStyleSetEditor.handleSubmit:failure",
          },
        });
        notifyUserError(error, t("styleSets.editor.saveFailed"));
      }),
  });

  const edit = (
    change: Pick<StyleDraft, "name"> | Pick<StyleDraft, "settings">,
  ) => {
    if (saving) {
      return;
    }
    const next = { ...current, ...change };
    setDraft(
      next.name === snapshot.name &&
        JSON.stringify(next.settings) === JSON.stringify(snapshot.settings)
        ? null
        : next,
    );
  };

  return (
    <Form
      className="flex-1"
      layout="sections"
      dirty={draft !== null}
      onDiscard={() => setDraft(null)}
      aria-busy={saving}
      onSubmit={submit}
    >
      <BlockingFields pending={saving}>
        <DialogHeader className="border-b pe-14">
          <StyleSetEditorTitle target={saveTarget.type} />
          <DialogDescription>
            {t("styleSets.editor.description")}
          </DialogDescription>
        </DialogHeader>
        <div className="grid min-h-0 flex-1 grid-cols-1 lg:grid-cols-[24rem_minmax(0,1fr)]">
          <div className="flex min-h-0 flex-col border-b lg:border-e lg:border-b-0">
            <div className="border-b px-5 py-4">
              <Field>
                <FieldLabel htmlFor="style-set-editor-name">
                  {t("common.name")}
                </FieldLabel>
                <Input
                  autoFocus
                  id="style-set-editor-name"
                  maxLength={DEFAULT_VARCHAR_MAX_LENGTH}
                  onChange={(event) =>
                    edit({ name: event.currentTarget.value })
                  }
                  required
                  value={name}
                />
              </Field>
            </div>
            <StyleSetEditorControls
              onChange={(next) => edit({ settings: next })}
              settings={settings}
            />
          </div>
          <StyleSetPreview
            organizationId={organizationId}
            settings={settings}
            source={
              saveTarget.type === "stella"
                ? { type: "stella" }
                : { type: "saved", styleSetId: saveTarget.styleSetId }
            }
          />
        </div>
        <DialogFooter>
          <DecisionBar
            footer
            cancel={
              <DialogClose render={<Button type="button" variant="outline" />}>
                {t("common.cancel")}
              </DialogClose>
            }
            main={
              <Button
                disabled={saving || name.trim() === ""}
                disabledReason={
                  saving
                    ? t("common.saving")
                    : t("knowledge.playbooks.nameRequired")
                }
                type="submit"
              >
                {saving ? t("common.loading") : t("common.save")}
              </Button>
            }
          />
        </DialogFooter>
      </BlockingFields>
    </Form>
  );
};

type StyleSetEditorTitleProps = {
  className?: string;
  target: "saved" | "stella";
};

const StyleSetEditorTitle = ({
  className,
  target,
}: StyleSetEditorTitleProps) => {
  const t = useTranslations();
  return (
    <DialogTitle className={className}>
      {target === "stella"
        ? t("styleSets.editor.createTitle")
        : t("styleSets.editor.editTitle")}
    </DialogTitle>
  );
};

const StyleSetEditorSkeleton = ({
  target,
}: Pick<StyleSetEditorTitleProps, "target">) => (
  <div className="flex min-h-0 flex-1 flex-col">
    <StyleSetEditorTitle className="sr-only" target={target} />
    <DialogHeader className="border-b pe-14">
      <Skeleton className="h-6 w-52" />
      <Skeleton className="h-4 w-80 max-w-full" />
    </DialogHeader>
    <div className="grid min-h-0 flex-1 grid-cols-1 lg:grid-cols-[24rem_minmax(0,1fr)]">
      <div className="space-y-4 border-b p-5 lg:border-e lg:border-b-0">
        <Skeleton className="h-8 w-full" />
        <Skeleton className="h-8 w-3/4" />
        <Skeleton className="h-24 w-full" />
        <Skeleton className="h-32 w-full" />
      </div>
      <div className="bg-muted-subtle flex justify-center p-10">
        <Skeleton className="h-full max-h-[42rem] w-full max-w-[32rem]" />
      </div>
    </div>
    <DialogFooter>
      <Skeleton className="h-8 w-20" />
      <Skeleton className="h-8 w-20" />
    </DialogFooter>
  </div>
);

const StyleSetEditorError = ({
  target,
}: Pick<StyleSetEditorTitleProps, "target">) => {
  const t = useTranslations();
  return (
    <div className="flex min-h-72 flex-1 items-center justify-center p-8">
      <StyleSetEditorTitle className="sr-only" target={target} />
      <p className="text-muted-foreground text-sm">
        {t("styleSets.editor.loadFailed")}
      </p>
    </div>
  );
};
