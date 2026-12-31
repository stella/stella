import { useState } from "react";

import { useMutation, useQueryClient } from "@tanstack/react-query";
import { Result } from "better-result";
import { useTranslations } from "use-intl";

import {
  CLAUSE_LANGUAGE_MAX_LENGTH,
  DEFAULT_VARCHAR_MAX_LENGTH,
} from "@stll/api-contract/limits";
import { Button } from "@stll/ui/button";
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
import { Input } from "@stll/ui/input";
import { Label } from "@stll/ui/label";
import {
  Select,
  SelectItem,
  SelectPopup,
  SelectTrigger,
  SelectValue,
} from "@stll/ui/select";
import { Textarea } from "@stll/ui/textarea";
import { stellaToast } from "@stll/ui/toast";

import type { ClauseParagraph } from "@/components/templates/clause-editor-types";
import { useSingleFlight } from "@/hooks/use-single-flight";
import { api } from "@/lib/api";
import { invokeCapability } from "@/lib/capabilities/capability-request";
import { detached } from "@/lib/detached";
import { unwrapApiResponse } from "@/lib/errors/api";
import { userErrorFromThrown } from "@/lib/errors/user-safe";
import { notifyUserError } from "@/lib/errors/user-toast";
import { useIdempotentSubmit } from "@/lib/idempotency/use-idempotent-submit";
import { toSafeId } from "@/lib/safe-id";
import { resourceMutation } from "@/lib/workspace-realtime";

import { ClauseEditor, type ClauseEditorReviewStatus } from "./clause-editor";

// ── Types ────────────────────────────────────────────

type CategoryOption = {
  id: string;
  name: string;
};

type ClauseFormData = {
  title: string;
  description: string;
  usageNotes: string;
  language: string;
  categoryId: string;
  bodyParagraphs: ClauseParagraph[];
};

type ClauseFormDialogProps = {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  categories: CategoryOption[];
};

const EMPTY_FORM: ClauseFormData = {
  title: "",
  description: "",
  usageNotes: "",
  language: "",
  categoryId: "",
  bodyParagraphs: [{ text: "" }],
};

type CreateClauseBody = Parameters<typeof api.clauses.put>[0];

// ── Component ────────────────────────────────────────

export const ClauseFormDialog = ({
  open,
  onOpenChange,
  categories,
}: ClauseFormDialogProps) => (
  <Dialog onOpenChange={onOpenChange} open={open}>
    {/* Mount only while open so each open instantiates a fresh
        form: cancel-then-reopen discards unsaved edits. */}
    {open ? (
      <ClauseFormDialogBody
        categories={categories}
        onOpenChange={onOpenChange}
      />
    ) : null}
  </Dialog>
);

type ClauseFormDialogBodyProps = {
  onOpenChange: (open: boolean) => void;
  categories: CategoryOption[];
};

const ClauseFormDialogBody = ({
  onOpenChange,
  categories,
}: ClauseFormDialogBodyProps) => {
  const idempotentSubmit = useIdempotentSubmit();
  const t = useTranslations();
  const queryClient = useQueryClient();

  const [form, setForm] = useState<ClauseFormData>(EMPTY_FORM);
  const createClause = useMutation({
    mutationFn: resourceMutation({
      mutation: "createClause",
      queryClient,
      scope: { type: "organization" },
      mutationFn: async (body: CreateClauseBody) =>
        unwrapApiResponse(
          await idempotentSubmit.run({
            operation: "clauses.create",
            send: async (creationPayload, replay) =>
              await invokeCapability("clauses.create", async (request) =>
                api.clauses.put(creationPayload, {
                  ...request,
                  headers: {
                    "Idempotency-Key": replay.headers["Idempotency-Key"],
                    ...request.headers,
                  },
                }),
              ),
            body,
          }),
        ),
    }),
  });
  const saving = createClause.isPending;
  // The create goes through the API directly, not a create hook, so the
  // census cannot find it: guard it here the same way.
  const once = useSingleFlight();
  const [reviewStatus, setReviewStatus] =
    useState<ClauseEditorReviewStatus>("resolved");

  const handleSave = async () => {
    if (!form.title.trim() || reviewStatus !== "resolved") {
      return;
    }

    const description = form.description.trim() || undefined;
    const usageNotes = form.usageNotes.trim() || undefined;
    const language = form.language.trim() || undefined;
    const categoryId =
      form.categoryId === ""
        ? undefined
        : toSafeId<"clauseCategory">(form.categoryId);

    const created = await Result.tryPromise(
      async () =>
        await createClause.mutateAsync({
          title: form.title.trim(),
          ...(description && { description }),
          ...(usageNotes && { usageNotes }),
          ...(language && { language }),
          ...(categoryId && { categoryId }),
          body: form.bodyParagraphs,
        }),
    );
    if (created.isErr()) {
      notifyUserError(created.error.cause, t("clauses.createFailed"), {
        description: userErrorFromThrown(
          created.error,
          t("common.unexpectedError"),
        ),
      });
      return;
    }

    stellaToast.add({
      type: "success",
      title: t("clauses.clauseCreated"),
    });
    onOpenChange(false);
  };

  const resolveSaveClauseDisabledReason = () => {
    if (saving) {
      return t("common.saving");
    }
    if (!form.title.trim()) {
      return t("common.enterTitle");
    }
    return t("common.finishReview");
  };

  return (
    <DialogPopup className="sm:max-w-lg">
      <DialogFormState
        dirty={JSON.stringify(form) !== JSON.stringify(EMPTY_FORM)}
        onDiscard={() => setForm(EMPTY_FORM)}
      />
      <DialogHeader>
        <DialogTitle>{t("clauses.createClause")}</DialogTitle>
      </DialogHeader>
      <DialogPanel className="grid gap-4">
        <div className="grid gap-1.5">
          <Label htmlFor="clause-title">{t("clauses.titleLabel")}</Label>
          <Input
            id="clause-title"
            maxLength={DEFAULT_VARCHAR_MAX_LENGTH}
            onChange={(e) =>
              setForm((f) => ({
                ...f,
                title: e.target.value,
              }))
            }
            placeholder={t("clauses.titlePlaceholder")}
            value={form.title}
          />
        </div>

        <div className="grid gap-1.5">
          <Label htmlFor="clause-description">{t("common.description")}</Label>
          <Input
            id="clause-description"
            onChange={(e) =>
              setForm((f) => ({
                ...f,
                description: e.target.value,
              }))
            }
            placeholder={t("clauses.descriptionPlaceholder")}
            value={form.description}
          />
        </div>

        <div className="grid grid-cols-2 gap-4">
          <div className="grid gap-1.5">
            <Label htmlFor="clause-language">{t("common.language")}</Label>
            <Input
              id="clause-language"
              maxLength={CLAUSE_LANGUAGE_MAX_LENGTH}
              onChange={(e) =>
                setForm((f) => ({
                  ...f,
                  language: e.target.value,
                }))
              }
              placeholder={t("clauses.languagePlaceholder")}
              value={form.language}
            />
          </div>

          <div className="grid gap-1.5">
            <span className="text-sm font-medium">{t("common.category")}</span>
            <Select
              onValueChange={(val) =>
                setForm((f) => ({
                  ...f,
                  categoryId: val ?? "",
                }))
              }
              value={form.categoryId || undefined}
            >
              <SelectTrigger aria-label={t("common.category")}>
                <SelectValue placeholder={t("common.uncategorized")} />
              </SelectTrigger>
              <SelectPopup>
                {categories.map((cat) => (
                  <SelectItem key={cat.id} value={cat.id}>
                    {cat.name}
                  </SelectItem>
                ))}
              </SelectPopup>
            </Select>
          </div>
        </div>

        <div className="grid gap-1.5">
          <span className="text-sm font-medium">{t("clauses.body")}</span>
          <ClauseEditor
            content={form.bodyParagraphs}
            onChange={(paragraphs) =>
              setForm((f) => ({
                ...f,
                bodyParagraphs: paragraphs,
              }))
            }
            onReviewStatusChange={setReviewStatus}
            title={form.title}
            usageNotes={form.usageNotes}
          />
        </div>

        <div className="grid gap-1.5">
          <Label htmlFor="clause-usage-notes">{t("clauses.usageNotes")}</Label>
          <Textarea
            className="min-h-[60px]"
            id="clause-usage-notes"
            onChange={(e) =>
              setForm((f) => ({
                ...f,
                usageNotes: e.target.value,
              }))
            }
            placeholder={t("clauses.usageNotesPlaceholder")}
            value={form.usageNotes}
          />
        </div>
      </DialogPanel>
      <DialogFooter>
        <DecisionBar
          footer
          cancel={
            <DialogClose render={<Button variant="outline" />}>
              {t("common.cancel")}
            </DialogClose>
          }
          main={
            <Button
              disabled={
                saving || !form.title.trim() || reviewStatus !== "resolved"
              }
              disabledReason={resolveSaveClauseDisabledReason()}
              onClick={() => {
                detached(once.run(handleSave), "clause-form-dialog.save");
              }}
            >
              {t("common.save")}
            </Button>
          }
        />
      </DialogFooter>
    </DialogPopup>
  );
};
