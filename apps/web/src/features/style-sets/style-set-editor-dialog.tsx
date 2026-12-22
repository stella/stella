import { useState } from "react";

import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useTranslations } from "use-intl";

import { DEFAULT_VARCHAR_MAX_LENGTH } from "@stll/api-contract/limits";
import { Button } from "@stll/ui/button";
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
  styleSetsKeys,
} from "@/features/style-sets/style-set-queries";
import { getAnalytics } from "@/lib/analytics/provider";
import { api } from "@/lib/api";
import { useAuthenticatedUser } from "@/lib/authenticated-user-context";
import { toAPIError } from "@/lib/errors/api";
import type { ToAPIErrorProps } from "@/lib/errors/api";
import { notifyUserError } from "@/lib/errors/user-toast";
import { useIdempotentSubmit } from "@/lib/idempotency/use-idempotent-submit";
import { queryView } from "@/lib/query-view.logic";
import { toSafeId } from "@/lib/safe-id";
import { useQueryViewError } from "@/lib/use-query-view";

type StyleSetEditorDialogProps = {
  target: StyleSetEditorTarget;
  onOpenChange: (open: boolean) => void;
  onSaved: () => Promise<void>;
};

export const StyleSetEditorDialog = ({
  target,
  onOpenChange,
  onSaved,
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
            onSaved={onSaved}
            organizationId={organizationId}
          />
        ) : (
          <SavedStyleEditorLoader
            onOpenChange={onOpenChange}
            onSaved={onSaved}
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
  onSaved,
}: Omit<StyleSetEditorDialogProps, "target"> & {
  organizationId: string;
}) => {
  const query = useQuery(stellaStyleEditorOptions(organizationId));
  const view = queryView(query);
  useQueryViewError(view, "StellaStyleEditorLoader:editor");
  if (view.type === "pending") {
    return <StyleSetEditorSkeleton />;
  }
  if (view.type !== "items") {
    return <StyleSetEditorError />;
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
      onSaved={onSaved}
      organizationId={organizationId}
    />
  );
};

const SavedStyleEditorLoader = ({
  organizationId,
  styleSetId,
  onOpenChange,
  onSaved,
}: Omit<StyleSetEditorDialogProps, "target"> & {
  organizationId: string;
  styleSetId: string;
}) => {
  const query = useQuery(styleSetEditorOptions({ organizationId, styleSetId }));
  const view = queryView(query);
  useQueryViewError(view, "SavedStyleEditorLoader:editor");
  if (view.type === "pending") {
    return <StyleSetEditorSkeleton />;
  }
  if (view.type !== "items") {
    return <StyleSetEditorError />;
  }
  const expectedUpdatedAt = new Date(view.items.updatedAt).toISOString();
  return (
    <LoadedStyleSetEditor
      key={JSON.stringify([organizationId, styleSetId])}
      onOpenChange={onOpenChange}
      onSaved={onSaved}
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

type LoadedStyleSetEditorProps = Omit<StyleSetEditorDialogProps, "target"> & {
  snapshot: StyleDraft;
  organizationId: string;
};

const LoadedStyleSetEditor = ({
  snapshot,
  organizationId,
  onOpenChange,
  onSaved,
}: LoadedStyleSetEditorProps) => {
  const idempotentSubmit = useIdempotentSubmit();
  const t = useTranslations();
  const queryClient = useQueryClient();
  // The first edit pins the whole snapshot, including its write precondition.
  const [draft, setDraft] = useState<StyleDraft | null>(null);
  const current = draft ?? snapshot;
  const { name, settings, saveTarget } = current;

  const finishSave = async (error: ToAPIErrorProps | null) => {
    if (error) {
      // An API error response reaches the user through the same toast as a
      // rejected request, so it has to reach analytics the same way too; the
      // catch in `handleSubmit` only ever sees the rejection.
      const apiError = toAPIError(error);
      getAnalytics().captureError(apiError, {
        fingerprintKey: "LoadedStyleSetEditor.finishSave:apiError",
        scope: {
          type: "handler",
          handlerId: "LoadedStyleSetEditor.finishSave:apiError",
        },
      });
      notifyUserError(apiError, t("styleSets.editor.saveFailed"));
      return;
    }

    await queryClient.invalidateQueries({
      queryKey: styleSetsKeys.all(organizationId),
    });
    await onSaved();
    stellaToast.add({
      type: "success",
      title: t("styleSets.editor.saved"),
    });
    onOpenChange(false);
  };

  const save = async () => {
    const normalizedName = name.trim();
    if (normalizedName === "") {
      return;
    }
    if (saveTarget.type === "stella") {
      const response = await idempotentSubmit.run({
        operation: 'api["style-sets"].editor',
        body: {
          name: normalizedName,
          settings,
        },
        send: async (body) => api["style-sets"].editor.put(body),
      });
      await finishSave(response.error);
      return;
    }

    const response = await api["style-sets"]({
      styleSetId: toSafeId<"styleSet">(saveTarget.styleSetId),
    }).editor.post({
      name: normalizedName,
      expectedUpdatedAt: saveTarget.expectedUpdatedAt,
      settings,
    });
    await finishSave(response.error);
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
          <DialogTitle>
            {saveTarget.type === "stella"
              ? t("styleSets.editor.createTitle")
              : t("styleSets.editor.editTitle")}
          </DialogTitle>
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
          <DialogClose render={<Button type="button" variant="outline" />}>
            {t("common.cancel")}
          </DialogClose>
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
        </DialogFooter>
      </BlockingFields>
    </Form>
  );
};

const StyleSetEditorSkeleton = () => (
  <div className="flex min-h-0 flex-1 flex-col">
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
      <div className="bg-muted/48 flex justify-center p-10">
        <Skeleton className="h-full max-h-[42rem] w-full max-w-[32rem]" />
      </div>
    </div>
    <DialogFooter>
      <Skeleton className="h-8 w-20" />
      <Skeleton className="h-8 w-20" />
    </DialogFooter>
  </div>
);

const StyleSetEditorError = () => {
  const t = useTranslations();
  return (
    <div className="flex min-h-72 flex-1 items-center justify-center p-8">
      <p className="text-muted-foreground text-sm">
        {t("styleSets.editor.loadFailed")}
      </p>
    </div>
  );
};
