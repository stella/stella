import { useState } from "react";

import { useTranslations } from "use-intl";

import {
  CLAUSE_LANGUAGE_MAX_LENGTH,
  DEFAULT_VARCHAR_MAX_LENGTH,
} from "@stll/api-contract/limits";
import { Button } from "@stll/ui/button";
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
import { detached } from "@/lib/detached";
import { toAPIError } from "@/lib/errors/api";
import { userErrorMessage } from "@/lib/errors/user-safe";
import { notifyUserError } from "@/lib/errors/user-toast";
import { useIdempotentSubmit } from "@/lib/idempotency/use-idempotent-submit";
import { toSafeId } from "@/lib/safe-id";

import { ClauseEditor, type ClauseEditorReviewStatus } from "./clause-editor";

// ── Types ────────────────────────────────────────────

type CategoryOption = {
  id: string;
  name: string;
};

type ClauseFormData = {
  id?: string | undefined;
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
  onSaved: () => void;
  categories: CategoryOption[];
  initial?: {
    id: string;
    title: string;
    description: string | null;
    usageNotes: string | null;
    language: string | null;
    categoryId: string | null;
    bodyParagraphs: ClauseParagraph[];
  };
};

const DEFAULT_BODY: ClauseParagraph[] = [{ text: "" }];

// ── Component ────────────────────────────────────────

export const ClauseFormDialog = ({
  open,
  onOpenChange,
  onSaved,
  categories,
  initial,
}: ClauseFormDialogProps) => (
  <Dialog onOpenChange={onOpenChange} open={open}>
    {/* Mount only while open so each open instantiates a fresh
        form: cancel-then-reopen discards unsaved edits (the
        behaviour the removed `open`-driven reset effect provided),
        and switching between create/edit-for-same-id re-seeds from
        `initial` without an effect. */}
    {open ? (
      <ClauseFormDialogBody
        categories={categories}
        initial={initial}
        onOpenChange={onOpenChange}
        onSaved={onSaved}
      />
    ) : null}
  </Dialog>
);

type ClauseFormDialogBodyProps = {
  onOpenChange: (open: boolean) => void;
  onSaved: () => void;
  categories: CategoryOption[];
  initial: ClauseFormDialogProps["initial"];
};

const ClauseFormDialogBody = ({
  onOpenChange,
  onSaved,
  categories,
  initial,
}: ClauseFormDialogBodyProps) => {
  const idempotentSubmit = useIdempotentSubmit();
  const t = useTranslations();
  const isEdit = !!initial?.id;

  const [form, setForm] = useState<ClauseFormData>(() => ({
    id: initial?.id,
    title: initial?.title ?? "",
    description: initial?.description ?? "",
    usageNotes: initial?.usageNotes ?? "",
    language: initial?.language ?? "",
    categoryId: initial?.categoryId ?? "",
    bodyParagraphs: initial?.bodyParagraphs ?? DEFAULT_BODY,
  }));
  const [initialForm] = useState(form);
  const [saving, setSaving] = useState(false);
  // The create goes through the API directly, not a create hook, so the
  // census cannot find it: guard it here the same way.
  const once = useSingleFlight();
  const [reviewStatus, setReviewStatus] =
    useState<ClauseEditorReviewStatus>("resolved");

  const handleSave = async () => {
    if (!form.title.trim() || reviewStatus !== "resolved") {
      return;
    }

    setSaving(true);

    const body = form.bodyParagraphs;

    if (isEdit && form.id) {
      const response = await api
        .clauses({ clauseId: toSafeId<"clause">(form.id) })
        .post({
          title: form.title.trim(),
          description: form.description.trim() || null,
          usageNotes: form.usageNotes.trim() || null,
          language: form.language.trim() || null,
          categoryId:
            form.categoryId === ""
              ? null
              : toSafeId<"clauseCategory">(form.categoryId),
          body,
        });

      setSaving(false);

      if (response.error) {
        notifyUserError(toAPIError(response.error), t("clauses.updateFailed"), {
          description: userErrorMessage(
            response.error,
            t("common.unexpectedError"),
          ),
        });
        return;
      }

      stellaToast.add({
        type: "success",
        title: t("clauses.clauseUpdated"),
      });
    } else {
      const description = form.description.trim() || undefined;
      const usageNotes = form.usageNotes.trim() || undefined;
      const language = form.language.trim() || undefined;
      const categoryId =
        form.categoryId === ""
          ? undefined
          : toSafeId<"clauseCategory">(form.categoryId);

      const response = await idempotentSubmit.run({
        operation: "clauses.create",
        send: async (creationPayload) => api.clauses.put(creationPayload),
        body: {
          title: form.title.trim(),
          ...(description && { description }),
          ...(usageNotes && { usageNotes }),
          ...(language && { language }),
          ...(categoryId && { categoryId }),
          body,
        },
      });

      setSaving(false);

      if (response.error) {
        notifyUserError(toAPIError(response.error), t("clauses.createFailed"), {
          description: userErrorMessage(
            response.error,
            t("common.unexpectedError"),
          ),
        });
        return;
      }

      stellaToast.add({
        type: "success",
        title: t("clauses.clauseCreated"),
      });
    }

    onOpenChange(false);
    onSaved();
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
        dirty={JSON.stringify(form) !== JSON.stringify(initialForm)}
        onDiscard={() => setForm(initialForm)}
      />
      <DialogHeader>
        <DialogTitle>
          {isEdit ? t("clauses.editClause") : t("clauses.createClause")}
        </DialogTitle>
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
              <SelectTrigger>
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
        <DialogClose render={<Button variant="ghost" />}>
          {t("common.cancel")}
        </DialogClose>
        <Button
          disabled={saving || !form.title.trim() || reviewStatus !== "resolved"}
          disabledReason={resolveSaveClauseDisabledReason()}
          onClick={() => {
            detached(once.run(handleSave), "clause-form-dialog.save");
          }}
        >
          {t("common.save")}
        </Button>
      </DialogFooter>
    </DialogPopup>
  );
};
