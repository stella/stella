import { Suspense, useId, useState } from "react";

import {
  useMutation,
  useQueryClient,
  useSuspenseQuery,
} from "@tanstack/react-query";
import { useNavigate } from "@tanstack/react-router";
import { Result } from "better-result";
import { useTranslations } from "use-intl";

import {
  EMPTY_LOCALE_INPUT_TEXT,
  localeInputText,
  parseLocaleMinorUnits,
} from "@stll/money";
import { Button } from "@stll/ui/button";
import { DecisionBar } from "@stll/ui/decision-bar";
import {
  Dialog,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogPopup,
  DialogTitle,
} from "@stll/ui/dialog";
import { useIsMounted } from "@stll/ui/effects";
import { Input } from "@stll/ui/input";
import { Label } from "@stll/ui/label";
import { Skeleton } from "@stll/ui/skeleton";

import {
  BlockingFields,
  useBlockingSubmission,
} from "@/components/blocking-form";
import { useSharedFlight } from "@/hooks/use-single-flight";
import { useFormattingLocale } from "@/i18n/formatting-context";
import { api } from "@/lib/api";
import { invokeCapability } from "@/lib/capabilities/capability-request";
import { toAPIError, unwrapApiResponse } from "@/lib/errors/api";
import { notifyUserError } from "@/lib/errors/user-toast";
import { useIdempotentSubmit } from "@/lib/idempotency/use-idempotent-submit";
import type { InvoicePrefillGrant } from "@/lib/organization/permissions/permission-grant";
import { toSafeId } from "@/lib/safe-id";
import { resourceMutation } from "@/lib/workspace-realtime";
import {
  invoicePrefillOptions,
  invoicesKeys,
} from "@/lib/workspaces/queries/invoices";
import type { InvoicePrefill } from "@/lib/workspaces/queries/invoices";

/** The draft a dialog opens once it is created. */
type CreatedInvoice = { id: string };

type CreateInvoiceBody = Parameters<ReturnType<typeof api.invoices>["put"]>[0];
type CreateLineBody = Parameters<
  ReturnType<ReturnType<typeof api.invoices>>["lines"]["post"]
>[0];

type AdvanceInvoiceVars = {
  workspaceId: string;
  /** What the matter's next invoice would start from, as the form showed it. */
  prefill: Pick<InvoicePrefill, "invoiceDate" | "vat">;
  currency: string;
  description: string;
  amountMinor: number;
};

const advanceInvoiceKey = (workspaceId: string) => [
  ...invoicesKeys.all(workspaceId),
  "createAdvanceInvoice",
];

/** Creates the draft and its one line. */
const useCreateAdvanceInvoice = (workspaceId: string) => {
  const t = useTranslations();
  const queryClient = useQueryClient();
  const submit = useIdempotentSubmit(advanceInvoiceKey(workspaceId));
  return resourceMutation({
    mutation: "createAdvanceInvoice",
    queryClient,
    mutationFn: async (
      variables: AdvanceInvoiceVars,
    ): Promise<CreatedInvoice> => {
      const created = unwrapApiResponse(
        await submit.run({
          operation: `invoices.${variables.workspaceId}.advance`,
          body: {
            documentType: "advance",
            invoiceDate: variables.prefill.invoiceDate,
            currency: variables.currency,
            timeEntryIds: [],
          } satisfies CreateInvoiceBody,
          send: async (payload, replay) =>
            await invokeCapability("invoices.create", async (request) =>
              api
                .invoices({
                  workspaceId: toSafeId<"workspace">(variables.workspaceId),
                })
                .put(payload, {
                  ...request,
                  headers: {
                    "Idempotency-Key": replay.headers["Idempotency-Key"],
                    ...request.headers,
                  },
                }),
            ),
        }),
      );
      // A refused or failed line still leaves the draft to finish on its own
      // page; returning it navigates there instead of inviting a second draft.
      const line = await Result.tryPromise(
        async () =>
          await submit.run({
            operation: `invoices.${created.id}.advance-line`,
            body: {
              source: {
                type: "manual",
                description: variables.description,
                quantity: "1",
                unitPriceMinor: variables.amountMinor,
              },
              vatRateBps: variables.prefill.vat.vatRateBps,
              vatTreatment: variables.prefill.vat.vatTreatment,
            } satisfies CreateLineBody,
            send: async (payload, replay) =>
              await invokeCapability("invoices.lines.create", async (request) =>
                api
                  .invoices({
                    workspaceId: toSafeId<"workspace">(variables.workspaceId),
                  })({
                    invoiceId: created.id,
                  })
                  .lines.post(payload, {
                    ...request,
                    headers: {
                      "Idempotency-Key": replay.headers["Idempotency-Key"],
                      ...request.headers,
                    },
                  }),
              ),
          }),
      );
      if (line.isErr()) {
        notifyUserError(line.error.cause, t("billing.failedToSave"), {
          unconfirmedWriteMessage: t("common.networkError"),
        });
      } else if (line.value.error) {
        notifyUserError(
          toAPIError(line.value.error),
          t("billing.failedToSave"),
          { unconfirmedWriteMessage: t("common.networkError") },
        );
      }
      return created;
    },
  });
};

type AdvanceInvoiceDialogProps = {
  grant: InvoicePrefillGrant;
  workspaceId: string;
  open: boolean;
  onOpenChange: (open: boolean) => void;
};

/**
 * Starts a draft advance invoice for the matter: one line for the agreed
 * amount at the VAT the matter's next invoice would carry. The draft opens
 * for review before it is issued.
 */
export const AdvanceInvoiceDialog = ({
  grant,
  workspaceId,
  open,
  onOpenChange,
}: AdvanceInvoiceDialogProps) => {
  const t = useTranslations();
  return (
    <Dialog onOpenChange={onOpenChange} open={open}>
      <DialogPopup className="max-w-md">
        {open && (
          <Suspense
            fallback={
              <div className="flex flex-col gap-3 p-4">
                <DialogTitle className="sr-only">
                  {t("billing.invoices.newAdvance")}
                </DialogTitle>
                <Skeleton className="h-5 w-40" />
                <Skeleton className="h-9 w-full" />
                <Skeleton className="h-9 w-full" />
              </div>
            }
          >
            <AdvanceInvoiceForm
              grant={grant}
              key={workspaceId}
              onClose={() => onOpenChange(false)}
              workspaceId={workspaceId}
            />
          </Suspense>
        )}
      </DialogPopup>
    </Dialog>
  );
};

const AdvanceInvoiceForm = ({
  grant,
  workspaceId,
  onClose,
}: {
  grant: InvoicePrefillGrant;
  workspaceId: string;
  onClose: () => void;
}) => {
  const t = useTranslations();
  const locale = useFormattingLocale();
  const navigate = useNavigate();
  const isMounted = useIsMounted();
  const queryClient = useQueryClient();
  const { data: prefill } = useSuspenseQuery(
    invoicePrefillOptions(grant, { workspaceId }),
  );
  const descriptionId = useId();
  const amountId = useId();
  const [description, setDescription] = useState("");
  const [amountInput, setAmountInput] = useState(EMPTY_LOCALE_INPUT_TEXT);
  // A matter with nothing billed and no seller currency has none to offer.
  const currency = prefill.currency;
  const amount =
    currency === null
      ? null
      : parseLocaleMinorUnits({ amount: amountInput, currency, locale });
  const amountMinor =
    amount !== null && amount.isOk() && amount.value > 0 ? amount.value : null;
  const trimmed = description.trim();
  const flight = useSharedFlight(advanceInvoiceKey(workspaceId));
  const createAdvanceInvoice = useCreateAdvanceInvoice(workspaceId);
  const create = useMutation({
    mutationFn: createAdvanceInvoice,
    onSuccess: async (created) => {
      // The write already started this read; the draft opens once it is in.
      await queryClient.invalidateQueries(
        { queryKey: invoicesKeys.all(workspaceId) },
        { cancelRefetch: false },
      );
      // A dialog dismissed while the draft was created leaves the page as it is.
      if (!isMounted()) {
        return;
      }
      onClose();
      await navigate({
        to: "/workspaces/$workspaceId/invoices/$invoiceId",
        params: { workspaceId, invoiceId: created.id },
      });
    },
  });

  const submitAdvance = async () => {
    if (amountMinor !== null && trimmed !== "" && currency !== null) {
      const submitted = await Result.tryPromise(
        async () =>
          await create.mutateAsync({
            workspaceId,
            prefill,
            currency,
            description: trimmed,
            amountMinor,
          }),
      );
      if (submitted.isErr()) {
        notifyUserError(submitted.error.cause, t("billing.failedToSave"), {
          unconfirmedWriteMessage: t("common.networkError"),
        });
      }
    }
  };
  const submission = useBlockingSubmission({
    sharedFlight: flight,
    onSubmit: submitAdvance,
  });

  return (
    <>
      <DialogHeader>
        <DialogTitle>{t("billing.invoices.newAdvance")}</DialogTitle>
        <DialogDescription>
          {t("billing.invoices.advance.description")}
        </DialogDescription>
      </DialogHeader>
      <BlockingFields
        pending={submission.pending}
        dirty={description !== "" || amountInput !== EMPTY_LOCALE_INPUT_TEXT}
        onDiscard={() => {
          setDescription("");
          setAmountInput(EMPTY_LOCALE_INPUT_TEXT);
        }}
      >
        <div className="flex flex-col gap-1.5 px-6">
          <Label htmlFor={descriptionId}>{t("common.description")}</Label>
          <Input
            id={descriptionId}
            onChange={(event) => setDescription(event.currentTarget.value)}
            value={description}
          />
        </div>
        <div className="flex flex-col gap-1.5 px-6 pb-6">
          <Label htmlFor={amountId}>
            {t("billing.amount")} {currency === null ? null : `(${currency})`}
          </Label>
          <Input
            aria-invalid={amountInput !== "" && amountMinor === null}
            dir="ltr"
            id={amountId}
            inputMode="decimal"
            onChange={(event) =>
              setAmountInput(localeInputText(event.currentTarget))
            }
            value={amountInput}
          />
          {amountInput !== "" && amountMinor === null && (
            <p className="text-destructive text-xs">
              {t("billing.amountMustBePositive")}
            </p>
          )}
        </div>
      </BlockingFields>
      <DialogFooter>
        <DecisionBar
          footer
          cancel={
            <Button
              disabled={submission.pending}
              disabledReason={t("common.loading")}
              onClick={onClose}
              size="sm"
              variant="outline"
            >
              {t("common.cancel")}
            </Button>
          }
          main={
            <Button
              disabled={
                amountMinor === null || trimmed === "" || submission.pending
              }
              disabledReason={
                submission.pending
                  ? t("common.loading")
                  : t("billing.invoices.advance.fillIn")
              }
              loading={submission.pending}
              onClick={submission.submit}
              size="sm"
            >
              {t("billing.invoices.advance.create")}
            </Button>
          }
        />
      </DialogFooter>
    </>
  );
};
