import { useId, useState } from "react";

import { useMutation, useQueryClient } from "@tanstack/react-query";
import { Link, useNavigate } from "@tanstack/react-router";
import { panic, Result } from "better-result";
import { useTranslations } from "use-intl";

import {
  type ConfirmedInvoiceRemovalType,
  INVOICE_REMOVAL_REASON_MAX_CHARS,
  type InvoiceNumberRelease,
  type InvoiceRemoval,
} from "@stll/api-contract";
import { Button } from "@stll/ui/button";
import { Checkbox } from "@stll/ui/checkbox";
import { DestructiveConfirm } from "@stll/ui/destructive-confirm-dialog";
import {
  Dialog,
  DialogDescription,
  DialogFooter,
  DialogFormState,
  DialogHeader,
  DialogPopup,
  DialogTitle,
} from "@stll/ui/dialog";
import { useIsMounted } from "@stll/ui/effects";
import { Trash2Icon } from "@stll/ui/icons";
import { Label } from "@stll/ui/label";
import { Textarea } from "@stll/ui/textarea";

import { InvoiceActionButton } from "@/features/billing/invoice-transition";
import { usePermissions } from "@/hooks/use-permissions";
import { useSharedFlight } from "@/hooks/use-single-flight";
import type { TranslationKey } from "@/i18n/types";
import { api } from "@/lib/api";
import { useAuthenticatedUser } from "@/lib/authenticated-user-context";
import { invokeCapability } from "@/lib/capabilities/capability-request";
import { detached } from "@/lib/detached";
import { unwrapApiResponse } from "@/lib/errors/api";
import { describeUserError, notifyUserError } from "@/lib/errors/user-toast";
import { useIdempotentSubmit } from "@/lib/idempotency/use-idempotent-submit";
import { readOrganizationToday } from "@/lib/organization/organization-today";
import { toSafeId } from "@/lib/safe-id";
import { resourceMutation } from "@/lib/workspace-realtime";
import { invoicesKeys } from "@/lib/workspaces/queries/invoices";
import { timeEntriesKeys } from "@/lib/workspaces/queries/time-entries";

const NUMBER_RELEASE_LABELS = {
  next_reuses: "billing.invoices.removal.numberReuses",
  gap: "billing.invoices.removal.numberGap",
  manual: "billing.invoices.removal.numberManual",
} as const satisfies Record<InvoiceNumberRelease, TranslationKey>;

type RemovableInvoice = {
  id: string;
  invoiceNumber: string | null;
  removal: InvoiceRemoval;
};

type InvoiceRemovalProps = {
  invoice: RemovableInvoice;
  workspaceId: string;
};

type DeletableRemoval = Extract<
  InvoiceRemoval,
  { type: ConfirmedInvoiceRemovalType }
>;

/**
 * Delete or Correct, exactly as the API's removal allows: a never-issued
 * draft is deleted after a plain confirmation; an issued invoice with no
 * delivery recorded in stella (or a delivered one issued as a non-VAT
 * payer's document) is deleted with a reason; a VAT payer's delivered invoice is corrected by a
 * credit note and a new draft. A blocked invoice offers neither; its next
 * step is the action the rest of the page already shows.
 */
export const InvoiceRemovalAction = ({
  invoice,
  workspaceId,
}: InvoiceRemovalProps) => {
  const [correctingId, setCorrectingId] = useState<string | null>(null);
  return (
    <>
      <InvoiceRemovalButton
        invoice={invoice}
        onCorrect={() => setCorrectingId(invoice.id)}
        workspaceId={workspaceId}
      />
      {/* Outlives its button: a read that shows the correction already made
          must not close the dialog before it opens the new draft. */}
      <CorrectInvoiceDialog
        invoice={invoice}
        onClose={() => setCorrectingId(null)}
        open={correctingId === invoice.id}
        workspaceId={workspaceId}
      />
    </>
  );
};

const InvoiceRemovalButton = ({
  invoice,
  onCorrect,
  workspaceId,
}: InvoiceRemovalProps & { onCorrect: () => void }) => {
  const { removal } = invoice;
  switch (removal.type) {
    case "deletable-draft":
      return <DeleteDraftAction invoice={invoice} workspaceId={workspaceId} />;
    case "deletable-unsent":
    case "deletable-sent-non-vat":
      return (
        <DeleteIssuedInvoiceAction
          invoice={invoice}
          removal={removal}
          workspaceId={workspaceId}
        />
      );
    case "correct-only":
      return <CorrectInvoiceButton onCorrect={onCorrect} />;
    case "blocked":
      return null;
    default:
      removal satisfies never;
      return panic("Unknown invoice removal");
  }
};

/** The replacement draft's link back to the invoice it corrects. */
export const CorrectedInvoiceLink = ({
  corrected,
  workspaceId,
}: {
  corrected: { id: string; invoiceNumber: string | null } | null;
  workspaceId: string;
}) => {
  const t = useTranslations();
  if (corrected === null) {
    return null;
  }
  return (
    <Link
      className="text-muted-foreground text-sm underline-offset-4 hover:underline"
      params={{ workspaceId, invoiceId: corrected.id }}
      to="/workspaces/$workspaceId/invoices/$invoiceId"
    >
      {t("billing.invoices.removal.correctsInvoice", {
        number: corrected.invoiceNumber ?? t("billing.invoices.statuses.draft"),
      })}
    </Link>
  );
};

/** A draft goes as it is; an issued invoice names its removal and a reason. */
type DeleteRequest =
  | { type: "draft" }
  | { type: "issued"; confirm: ConfirmedInvoiceRemovalType; reason: string };

const deleteBody = (
  request: DeleteRequest,
): { confirm?: ConfirmedInvoiceRemovalType; reason?: string } => {
  switch (request.type) {
    case "draft":
      return {};
    case "issued":
      return { confirm: request.confirm, reason: request.reason };
    default:
      request satisfies never;
      return panic("Unknown invoice delete request");
  }
};

const useDeleteInvoice = ({
  invoice,
  workspaceId,
  errorOwner,
  onDeleted,
}: InvoiceRemovalProps & {
  /** A confirmation shows the failure itself. */
  errorOwner: "toast" | "dialog";
  onDeleted?: () => void;
}) => {
  const t = useTranslations();
  const navigate = useNavigate();
  const queryClient = useQueryClient();
  const isMounted = useIsMounted();
  const deleteInvoice = resourceMutation({
    mutation: "deleteInvoice",
    queryClient,
    mutationFn: async (variables: {
      workspaceId: string;
      request: DeleteRequest;
    }) =>
      await invokeCapability("invoices.delete", async (capability) =>
        unwrapApiResponse(
          await api
            .invoices({
              workspaceId: toSafeId<"workspace">(variables.workspaceId),
            })({ invoiceId: toSafeId<"invoice">(invoice.id) })
            .delete(deleteBody(variables.request), capability),
        ),
      ),
  });
  return useMutation({
    mutationFn: async (request: DeleteRequest) =>
      await deleteInvoice({ workspaceId, request }),
    onSuccess: async () => {
      // Deleting returns the invoice's time entries and expenses to unbilled.
      await Promise.all([
        queryClient.invalidateQueries({
          queryKey: invoicesKeys.all(workspaceId),
        }),
        queryClient.invalidateQueries({
          queryKey: timeEntriesKeys.all(workspaceId),
        }),
      ]);
      if (!isMounted()) {
        return;
      }
      onDeleted?.();
      await navigate({
        to: "/workspaces/$workspaceId/invoices",
        params: { workspaceId },
      });
    },
    onError: (error) => {
      if (errorOwner === "toast") {
        notifyUserError(error, t("common.somethingWentWrong"));
      }
    },
  });
};

const DeleteDraftAction = ({ invoice, workspaceId }: InvoiceRemovalProps) => {
  const t = useTranslations();
  const canDelete = usePermissions({ invoice: ["delete"] });
  const remove = useDeleteInvoice({
    invoice,
    workspaceId,
    errorOwner: "dialog",
  });
  if (!canDelete) {
    return null;
  }
  return (
    <DestructiveConfirm
      cancelLabel={t("common.cancel")}
      confirmLabel={t("billing.invoices.removal.deleteInvoice")}
      description={t("billing.invoices.confirmDelete")}
      describeFailure={(error) =>
        describeUserError(error, t("common.somethingWentWrong"))
      }
      onConfirm={async () => {
        await remove.mutateAsync({ type: "draft" });
        return "done";
      }}
      title={t("billing.invoices.deleteDraftTitle")}
      trigger={
        <InvoiceActionButton size="sm" variant="destructive">
          <Trash2Icon className="size-3.5" />
          {t("common.delete")}
        </InvoiceActionButton>
      }
    />
  );
};

const DeleteIssuedInvoiceAction = ({
  invoice,
  removal,
  workspaceId,
}: InvoiceRemovalProps & { removal: DeletableRemoval }) => {
  const t = useTranslations();
  const [open, setOpen] = useState(false);
  const canDelete = usePermissions({ invoice: ["delete"] });
  if (!canDelete) {
    return null;
  }
  return (
    <>
      <InvoiceActionButton
        onClick={() => setOpen(true)}
        size="sm"
        variant="destructive"
      >
        <Trash2Icon className="size-3.5" />
        {t("billing.invoices.removal.deleteInvoice")}
      </InvoiceActionButton>
      <Dialog onOpenChange={setOpen} open={open}>
        <DialogPopup className="max-w-md">
          {open && (
            <DeleteIssuedInvoiceForm
              invoice={invoice}
              onClose={() => setOpen(false)}
              removal={removal}
              workspaceId={workspaceId}
            />
          )}
        </DialogPopup>
      </Dialog>
    </>
  );
};

const DeleteIssuedInvoiceForm = ({
  invoice,
  removal,
  workspaceId,
  onClose,
}: InvoiceRemovalProps & {
  removal: DeletableRemoval;
  onClose: () => void;
}) => {
  const t = useTranslations();
  const ids = useId();
  const [reason, setReason] = useState("");
  const [acknowledged, setAcknowledged] = useState(false);
  const remove = useDeleteInvoice({
    invoice,
    workspaceId,
    errorOwner: "toast",
    onDeleted: onClose,
  });
  const flight = useSharedFlight([
    ...invoicesKeys.byId(workspaceId, invoice.id),
    "deleteInvoice",
  ]);
  const sent = removal.type === "deletable-sent-non-vat";
  const number = removal.invoiceNumber ?? invoice.invoiceNumber ?? "";
  const missing = (() => {
    if (reason.trim().length === 0) {
      return t("billing.invoices.removal.reasonRequired");
    }
    if (sent && !acknowledged) {
      return t("billing.invoices.removal.acknowledgeRequired");
    }
    return null;
  })();

  return (
    <>
      <DialogFormState
        dirty={reason.length > 0 || acknowledged}
        onDiscard={() => {
          setReason("");
          setAcknowledged(false);
        }}
      />
      <DialogHeader>
        <DialogTitle>
          {sent
            ? t("billing.invoices.removal.deleteSentTitle")
            : t("billing.invoices.removal.deleteUnsentTitle", { number })}
        </DialogTitle>
        <DialogDescription>
          {sent
            ? t("billing.invoices.removal.deleteSentDescription", { number })
            : t("billing.invoices.removal.deleteUnsentDescription")}
        </DialogDescription>
      </DialogHeader>
      <div className="mx-6 mb-6 flex flex-col gap-4">
        <p className="text-sm">
          {t(NUMBER_RELEASE_LABELS[removal.numberRelease], { number })}
        </p>
        <div className="flex flex-col gap-2">
          <Label htmlFor={`${ids}-reason`}>{t("common.reason")}</Label>
          <Textarea
            aria-describedby={`${ids}-reason-hint`}
            id={`${ids}-reason`}
            maxLength={INVOICE_REMOVAL_REASON_MAX_CHARS}
            onChange={(event) => setReason(event.target.value)}
            placeholder={t("billing.invoices.removal.reasonPlaceholder")}
            rows={3}
            value={reason}
          />
          <p
            className="text-muted-foreground text-xs"
            id={`${ids}-reason-hint`}
          >
            {t("billing.invoices.removal.reasonHint")}
          </p>
        </div>
        {sent && (
          <div className="flex min-h-11 items-center gap-2">
            <Checkbox
              checked={acknowledged}
              id={`${ids}-acknowledged`}
              onCheckedChange={setAcknowledged}
            />
            <Label htmlFor={`${ids}-acknowledged`}>
              {t("billing.invoices.removal.sentAcknowledge")}
            </Label>
          </div>
        )}
      </div>
      <DialogFooter>
        <Button onClick={onClose} size="sm" variant="ghost">
          {t("common.cancel")}
        </Button>
        <Button
          disabled={missing !== null || flight.pending}
          disabledReason={missing ?? t("common.loading")}
          onClick={() =>
            detached(
              flight.run(
                async () =>
                  await Result.tryPromise(
                    async () =>
                      await remove.mutateAsync({
                        type: "issued",
                        confirm: removal.type,
                        reason: reason.trim(),
                      }),
                  ),
              ),
              "invoices.delete",
            )
          }
          size="sm"
          variant="destructive"
        >
          {t("billing.invoices.removal.deleteInvoice")}
        </Button>
      </DialogFooter>
    </>
  );
};

const CorrectInvoiceButton = ({ onCorrect }: { onCorrect: () => void }) => {
  const t = useTranslations();
  const canCreate = usePermissions({ invoice: ["create"] });
  return canCreate ? (
    <InvoiceActionButton onClick={onCorrect} size="sm" variant="outline">
      {t("billing.invoices.removal.correctInvoice")}
    </InvoiceActionButton>
  ) : null;
};

const correctInvoiceKey = (workspaceId: string, invoiceId: string) => [
  ...invoicesKeys.byId(workspaceId, invoiceId),
  "correctInvoice",
];

/**
 * Creates the credit note and the new draft. A retry repeats the unconfirmed
 * request with its day, also after the dialog or the page was left.
 */
const useCorrectInvoice = ({ invoice, workspaceId }: InvoiceRemovalProps) => {
  const user = useAuthenticatedUser();
  const queryClient = useQueryClient();
  const submit = useIdempotentSubmit(
    correctInvoiceKey(workspaceId, invoice.id),
  );
  return resourceMutation({
    mutation: "correctInvoice",
    queryClient,
    mutationFn: async (variables: { workspaceId: string }) => {
      const today = await readOrganizationToday(queryClient, {
        organizationId: user.activeOrganizationId,
        userId: user.id,
      });
      return unwrapApiResponse(
        await submit.runDated({
          operation: `invoices.${variables.workspaceId}.correct.${invoice.id}`,
          day: { type: "automatic", today },
          body: {},
          send: async (_payload, replay) =>
            await invokeCapability(
              "invoices.corrections.create",
              async (request) =>
                api
                  .invoices({
                    workspaceId: toSafeId<"workspace">(variables.workspaceId),
                  })({ invoiceId: toSafeId<"invoice">(invoice.id) })
                  .corrections.post(
                    { creditNoteDate: replay.day },
                    {
                      ...request,
                      headers: {
                        "Idempotency-Key": replay.headers["Idempotency-Key"],
                        ...request.headers,
                      },
                    },
                  ),
            ),
        }),
      );
    },
  });
};

const CorrectInvoiceDialog = ({
  invoice,
  open,
  onClose,
  workspaceId,
}: InvoiceRemovalProps & { open: boolean; onClose: () => void }) => (
  <Dialog
    onOpenChange={(next) => {
      if (!next) {
        onClose();
      }
    }}
    open={open}
  >
    <DialogPopup className="max-w-md">
      {open && (
        <CorrectInvoiceForm
          invoice={invoice}
          onClose={onClose}
          workspaceId={workspaceId}
        />
      )}
    </DialogPopup>
  </Dialog>
);

const CorrectInvoiceForm = ({
  invoice,
  workspaceId,
  onClose,
}: InvoiceRemovalProps & { onClose: () => void }) => {
  const t = useTranslations();
  const navigate = useNavigate();
  const queryClient = useQueryClient();
  const isMounted = useIsMounted();
  const flight = useSharedFlight(correctInvoiceKey(workspaceId, invoice.id));
  const correctInvoice = useCorrectInvoice({ invoice, workspaceId });
  const number = invoice.invoiceNumber ?? "";

  const correct = useMutation({
    mutationFn: correctInvoice,
    onSuccess: async (corrected) => {
      await queryClient.invalidateQueries({
        queryKey: invoicesKeys.all(workspaceId),
      });
      // A dialog dismissed while the drafts were created leaves the page as it is.
      if (!isMounted()) {
        return;
      }
      onClose();
      await navigate({
        to: "/workspaces/$workspaceId/invoices/$invoiceId",
        params: { workspaceId, invoiceId: corrected.replacementInvoiceId },
      });
    },
    onError: (error) => notifyUserError(error, t("common.somethingWentWrong")),
  });

  return (
    <>
      <DialogHeader>
        <DialogTitle>
          {t("billing.invoices.removal.correctTitle", { number })}
        </DialogTitle>
        <DialogDescription>
          {t("billing.invoices.removal.correctDescription")}
        </DialogDescription>
      </DialogHeader>
      <DialogFooter>
        <Button onClick={onClose} size="sm" variant="ghost">
          {t("common.cancel")}
        </Button>
        <Button
          disabled={flight.pending}
          disabledReason={t("common.loading")}
          onClick={() =>
            detached(
              flight.run(
                async () =>
                  await Result.tryPromise(
                    async () => await correct.mutateAsync({ workspaceId }),
                  ),
              ),
              "invoices.correct",
            )
          }
          size="sm"
        >
          {t("billing.invoices.removal.correctConfirm")}
        </Button>
      </DialogFooter>
    </>
  );
};
