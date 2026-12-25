import { useForm, useSelector } from "@tanstack/react-form";
import {
  useInfiniteQuery,
  useMutation,
  useQuery,
  useQueryClient,
} from "@tanstack/react-query";
import { panic, Result } from "better-result";
import { useTranslations } from "use-intl";
import { createStore, useStore } from "zustand";

import { INVOICE_SEND_LIMITS } from "@stll/api-contract";
import { Temporal } from "@stll/time";
import {
  AlertDialog,
  AlertDialogClose,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogPopup,
  AlertDialogTitle,
  AlertDialogTrigger,
} from "@stll/ui/alert-dialog";
import { Button } from "@stll/ui/button";
import { DialogTitle } from "@stll/ui/dialog";
import { useIsMounted } from "@stll/ui/effects";
import {
  Field,
  FieldDescription,
  FieldError,
  FieldLabel,
} from "@stll/ui/field";
import { Form } from "@stll/ui/form";
import { Heading } from "@stll/ui/heading";
import { MailIcon, SendIcon } from "@stll/ui/icons";
import { Skeleton } from "@stll/ui/skeleton";
import { Textarea } from "@stll/ui/textarea";
import { stellaToast } from "@stll/ui/toast";
import { TruncatedText } from "@stll/ui/truncated-text";
import { cn } from "@stll/ui/utils";

import { InvoiceActionButton } from "@/features/billing/invoice-transition";
import { type SharedFlight, useSharedFlight } from "@/hooks/use-single-flight";
import { useFormatter } from "@/i18n/formatting-context";
import { clientKeyedState } from "@/lib/account/query-client-state";
import { api } from "@/lib/api";
import { useAuthenticatedUser } from "@/lib/authenticated-user-context";
import { invokeCapability } from "@/lib/capabilities/capability-request";
import { detached } from "@/lib/detached";
import { unwrapApiResponse } from "@/lib/errors/api";
import { notifyUserError } from "@/lib/errors/user-toast";
import { useIdempotentSubmit } from "@/lib/idempotency/use-idempotent-submit";
import type { FeatureAdmission } from "@/lib/organization/feature-access/access";
import { queryView } from "@/lib/query-view.logic";
import type { QueryView } from "@/lib/query-view.logic";
import { MEDIUM_DATE_SHORT_TIME_FORMAT } from "@/lib/relative-time";
import { toSafeId } from "@/lib/safe-id";
import { schemaFormOptions, toFormErrors } from "@/lib/schema";
import { useQueryViewError } from "@/lib/use-query-view";
import { resourceMutation } from "@/lib/workspace-realtime";
import {
  invoiceSendsInfiniteOptions,
  invoiceSendsOptions,
  invoicesKeys,
} from "@/lib/workspaces/queries/invoices";
import type { InvoiceSends } from "@/lib/workspaces/queries/invoices";

import {
  failedSendOutcome,
  initialRecipientsText,
  sendInvoiceFormSchema,
} from "./invoice-sends.logic";

type InvoiceSend = InvoiceSends["items"][number];
type LinkStatus = InvoiceSend["linkStatus"];

const LINK_STATUS_STYLES = {
  active: "bg-[var(--option-emerald-bg)] text-[var(--option-emerald-fg)]",
  expired: "bg-muted text-muted-foreground",
  pending: "bg-muted text-muted-foreground",
  revoked: "bg-muted text-muted-foreground",
  failed: "bg-[var(--option-red-bg)] text-[var(--option-red-fg)]",
} as const satisfies Record<LinkStatus, string>;

type InvoiceRef = { workspaceId: string; invoiceId: string };

const invoiceApi = ({ workspaceId, invoiceId }: InvoiceRef) =>
  api.invoices({ workspaceId: toSafeId<"workspace">(workspaceId) })({
    invoiceId: toSafeId<"invoice">(invoiceId),
  });

/** What the last send left without an answer, or nothing. */
type UnansweredSend =
  { type: "none" } | { type: "open" | "unknown"; requestId: string };

/** Kept past the dialog, like the flight and the request id it belongs to. */
const unansweredSends = clientKeyedState(() =>
  createStore<UnansweredSend>(() => ({ type: "none" })),
);

type SendInvoiceFormProps = InvoiceRef & {
  admission: FeatureAdmission<"invoice-links">;
  invoiceNumber: string;
  /** Addresses to start from; null starts from the client's. */
  recipients: readonly string[] | null;
  onClose: () => void;
};

/** The send dialog's body: who gets the link, and an optional note. */
export const SendInvoiceForm = ({
  workspaceId,
  invoiceId,
  invoiceNumber,
  recipients,
  onClose,
}: SendInvoiceFormProps) => {
  const t = useTranslations("billing.invoices.sending");
  const rootT = useTranslations();
  const queryClient = useQueryClient();
  const isMounted = useIsMounted();
  const sendKey = [...invoicesKeys.byId(workspaceId, invoiceId), "sendInvoice"];
  const flight = useSharedFlight(sendKey);
  const userId = useAuthenticatedUser().id;
  const sends = queryView(
    useQuery(invoiceSendsOptions({ workspaceId, invoiceId, userId })),
    { isEmpty: () => false },
  );
  useQueryViewError(sends, "SendInvoiceForm:query");

  const createSend = resourceMutation({
    mutation: "sendInvoice",
    queryClient,
    mutationFn: async ({
      recipients: to,
      message,
      requestId,
      ...invoice
    }: InvoiceRef & {
      requestId: string;
      recipients: string[];
      message: string;
    }) =>
      await invokeCapability("invoices.sends.create", async (request) =>
        unwrapApiResponse(
          await invoiceApi(invoice).sends.post(
            {
              requestId: toSafeId<"invoiceSend">(requestId),
              recipients: to,
              ...(message === "" ? {} : { message }),
            },
            request,
          ),
        ),
      ),
  });

  // The same addresses and note keep one id until their send is answered, so
  // a retry after a lost reply finds the first send instead of emailing again.
  const submit = useIdempotentSubmit(sendKey);
  const unansweredStore = unansweredSends(queryClient, [...sendKey, userId]);
  const unanswered = useStore(unansweredStore);
  const recordedSend =
    sends.type === "items" && unanswered.type !== "none"
      ? sends.items.items.find(({ id }) => id === unanswered.requestId)
      : undefined;

  const send = async (values: { recipients: string[]; message: string }) => {
    const body = { workspaceId, invoiceId, ...values };
    const operation = "invoices.sends.create";
    const request = submit.prepare({ body, operation });
    const requestId = request.headers["Idempotency-Key"];
    const sent = await Result.tryPromise({
      try: async () =>
        await submit.run({
          body,
          operation,
          request,
          send: async (invoiceSend, { headers }) =>
            await createSend({
              ...invoiceSend,
              requestId: headers["Idempotency-Key"],
            }),
        }),
      catch: (cause: unknown): unknown => cause,
    });
    if (Result.isError(sent)) {
      const outcome = failedSendOutcome(sent.error);
      if (outcome !== "open") {
        submit.reset();
      }
      unansweredStore.setState(
        outcome === "finished"
          ? { type: "none" }
          : { type: outcome, requestId },
        true,
      );
      if (outcome === "unknown") {
        // The form keeps this answer in view until the next send; a dialog
        // closed meanwhile shows it when opened again.
        if (!isMounted()) {
          stellaToast.add({ type: "warning", title: t("outcomeUnknown") });
        }
        return null;
      }
      notifyUserError(sent.error, t("failed"));
      return null;
    }
    unansweredStore.setState({ type: "none" }, true);
    return sent.value;
  };

  const onSent = ({ failedRecipients }: { failedRecipients: string[] }) => {
    stellaToast.add({
      type: failedRecipients.length === 0 ? "success" : "warning",
      title:
        failedRecipients.length === 0
          ? t("sent")
          : t("sentPartial", { addresses: failedRecipients.join(", ") }),
    });
    // A dialog closed while this was sent may have been opened again.
    if (isMounted()) {
      onClose();
    }
  };

  const title = rootT("billing.invoices.sending.title", {
    number: invoiceNumber,
  });
  if (sends.type === "pending") {
    return (
      <div className="flex flex-col gap-3 p-4">
        <DialogTitle className="sr-only">{title}</DialogTitle>
        <Skeleton className="h-4 w-40" />
        <Skeleton className="h-20 w-full" />
        <Skeleton className="h-16 w-full" />
      </div>
    );
  }

  return (
    <SendInvoiceFields
      flight={flight}
      defaultRecipients={initialRecipientsText(
        recipients,
        // Without the history the form still sends; it starts empty.
        sends.type === "items" ? sends.items.defaultRecipients : [],
      )}
      invoiceNumber={invoiceNumber}
      onClose={onClose}
      onSent={onSent}
      replyTo={sends.type === "items" ? sends.items.replyTo : null}
      outcomeUnknown={
        unanswered.type === "unknown" &&
        (recordedSend === undefined ||
          recordedSend.deliveryStatus === "pending")
      }
      recordedSend={recordedSend}
      send={send}
      title={title}
    />
  );
};

type SendInvoiceFieldsProps = {
  flight: SharedFlight;
  title: string;
  invoiceNumber: string;
  defaultRecipients: string;
  replyTo: string | null;
  /** The send an unanswered request already made, once the history shows it. */
  recordedSend: InvoiceSend | undefined;
  /** Whether that send ended without anyone knowing if it was delivered. */
  outcomeUnknown: boolean;
  send: (values: {
    recipients: string[];
    message: string;
  }) => Promise<{ failedRecipients: string[] } | null>;
  onSent: (result: { failedRecipients: string[] }) => void;
  onClose: () => void;
};

const SendInvoiceFields = ({
  flight,
  title,
  defaultRecipients,
  replyTo,
  recordedSend,
  outcomeUnknown,
  send,
  onSent,
  onClose,
}: SendInvoiceFieldsProps) => {
  const t = useTranslations("billing.invoices.sending");
  const rootT = useTranslations();
  const schema = sendInvoiceFormSchema({
    required: t("recipientsRequired"),
    tooMany: t("recipientsTooMany", { max: INVOICE_SEND_LIMITS.maxRecipients }),
    invalid: t("recipientsInvalid"),
    messageTooLong: t("messageTooLong", {
      max: INVOICE_SEND_LIMITS.messageMaxChars,
    }),
  });
  const form = useForm(
    schemaFormOptions({
      schema,
      defaultValues: { recipients: defaultRecipients, message: "" },
      submitValues: "schema-output",
      onSubmit: async ({ value }) => {
        const sent = await send(value);
        if (sent !== null) {
          onSent(sent);
        }
      },
    }),
  );
  const { formErrors, dirty } = useSelector(form.store, (s) => ({
    formErrors: toFormErrors(s.fieldMeta),
    dirty: !s.isDefaultValue,
  }));

  return (
    // The margin sits outside the form: the form fills the width it is given.
    <div className="m-4">
      <Form
        dirty={dirty}
        errors={formErrors}
        onDiscard={() => form.reset()}
        onSubmit={(event) => {
          event.preventDefault();
          detached(
            flight.run(async () => await form.handleSubmit()),
            "invoice-send.submit",
          );
        }}
      >
        <div className="flex flex-col gap-1">
          <DialogTitle size="sm">{title}</DialogTitle>
          <p className="text-muted-foreground text-xs">{t("linkInfo")}</p>
        </div>
        <form.Field name="recipients">
          {(field) => (
            <Field name={field.name}>
              <FieldLabel>{t("recipients")}</FieldLabel>
              <Textarea
                dir="ltr"
                onBlur={field.handleBlur}
                onChange={(event) => field.handleChange(event.target.value)}
                rows={3}
                value={field.state.value}
              />
              <FieldDescription>
                {t("recipientsHint", {
                  max: INVOICE_SEND_LIMITS.maxRecipients,
                })}
              </FieldDescription>
              <FieldError />
            </Field>
          )}
        </form.Field>
        <form.Field name="message">
          {(field) => (
            <Field name={field.name}>
              <FieldLabel>{t("message")}</FieldLabel>
              <Textarea
                maxLength={INVOICE_SEND_LIMITS.messageMaxChars}
                onBlur={field.handleBlur}
                onChange={(event) => field.handleChange(event.target.value)}
                placeholder={t("messagePlaceholder")}
                rows={3}
                value={field.state.value}
              />
              <FieldError />
            </Field>
          )}
        </form.Field>
        {replyTo === null ? null : (
          <p className="text-muted-foreground text-xs">
            {t("replyTo", { address: replyTo })}
          </p>
        )}
        {outcomeUnknown ? (
          <p className="text-sm" role="alert">
            {t("outcomeUnknown")}
          </p>
        ) : null}
        {recordedSend === undefined ? null : (
          <div className="flex flex-col gap-1" role="status">
            <p className="text-sm font-medium">{t("historyTitle")}</p>
            <InvoiceSendSummary send={recordedSend} />
          </div>
        )}
        <div className="flex justify-end gap-2">
          <Button onClick={onClose} type="button" variant="ghost">
            {rootT("common.cancel")}
          </Button>
          <Button loading={flight.pending} type="submit">
            <SendIcon className="size-3.5" />
            {rootT("billing.invoices.send")}
          </Button>
        </div>
      </Form>
    </div>
  );
};

// History and revocation remain available; only a new send needs admission.
type InvoiceSendControl =
  | { type: "hidden" }
  | {
      type: "available";
      admission: FeatureAdmission<"invoice-links">;
      onSendAgain: (recipients: readonly string[]) => void;
    };

type InvoiceSendsSectionProps = InvoiceRef & {
  sendControl: InvoiceSendControl;
};

/** The invoice's delivery history: each send, its link, and its controls. */
export const InvoiceSendsSection = ({
  workspaceId,
  invoiceId,
  sendControl,
}: InvoiceSendsSectionProps) => {
  const t = useTranslations("billing.invoices.sending");
  const rootT = useTranslations();
  const userId = useAuthenticatedUser().id;
  const sends = useInfiniteQuery(
    invoiceSendsInfiniteOptions({ workspaceId, invoiceId, userId }),
  );
  const view = queryView(sends);
  useQueryViewError(view, "InvoiceSendsSection:query");

  return (
    <section className="rounded-lg border">
      <div className="flex items-center gap-2 border-b px-4 py-3">
        <MailIcon className="text-muted-foreground size-4" />
        <Heading level={3} variant="label">
          {t("historyTitle")}
        </Heading>
      </div>
      <InvoiceSendsBody
        sendControl={sendControl}
        invoiceId={invoiceId}
        view={view}
        workspaceId={workspaceId}
      />
      {sends.hasNextPage && (
        <div className="border-t px-4 py-2">
          <Button
            loading={sends.isFetchingNextPage}
            onClick={() => {
              detached(sends.fetchNextPage(), "invoice-sends.fetch-next-page");
            }}
            size="sm"
            type="button"
            variant="ghost"
          >
            {rootT("common.loadMore")}
          </Button>
        </div>
      )}
    </section>
  );
};

const InvoiceSendsBody = ({
  view,
  ...row
}: InvoiceSendsSectionProps & {
  view: QueryView<InvoiceSend[], Error>;
}) => {
  const t = useTranslations("billing.invoices.sending");
  switch (view.type) {
    case "pending":
      return (
        <div className="flex flex-col gap-2 p-4">
          <Skeleton className="h-4 w-2/3" />
          <Skeleton className="h-4 w-1/2" />
        </div>
      );
    case "error":
      return (
        <p className="text-muted-foreground p-4 text-sm">{t("loadFailed")}</p>
      );
    case "empty":
      return (
        <p className="text-muted-foreground p-4 text-sm">{t("historyEmpty")}</p>
      );
    case "items":
      return (
        <ul className="divide-y">
          {view.items.map((send) => (
            <InvoiceSendRow key={send.id} send={send} {...row} />
          ))}
        </ul>
      );
    default:
      view satisfies never;
      return panic("Unhandled invoice sends view");
  }
};

/** Who one send went to, when, and what became of its link. */
const InvoiceSendSummary = ({ send }: { send: InvoiceSend }) => {
  const t = useTranslations("billing.invoices.sending");
  const format = useFormatter();
  const when = (iso: string) =>
    format.dateTime(
      Temporal.Instant.from(iso).epochMilliseconds,
      MEDIUM_DATE_SHORT_TIME_FORMAT,
    );

  return (
    <div className="flex min-w-0 flex-col gap-1">
      <TruncatedText className="text-sm font-medium" dir="ltr" render={<p />}>
        {send.recipients.join(", ")}
      </TruncatedText>
      <p className="text-muted-foreground text-xs">
        {send.sentBy === null
          ? when(send.createdAt)
          : t("sentBy", {
              date: when(send.createdAt),
              name: send.sentBy.name,
            })}
      </p>
      <div className="flex flex-wrap items-center gap-2 text-xs">
        <span
          className={cn(
            "inline-flex items-center rounded-md px-2 py-0.5 font-medium",
            LINK_STATUS_STYLES[send.linkStatus],
          )}
        >
          {t(`linkStatus.${send.linkStatus}`)}
        </span>
        <span className="text-muted-foreground">
          {send.firstViewedAt === null
            ? t("notOpened")
            : t("opened", { date: when(send.firstViewedAt) })}
        </span>
      </div>
      {send.failedRecipients.length > 0 && send.linkStatus !== "failed" ? (
        <p className="text-xs text-[var(--option-red-fg)]" dir="ltr">
          {t("notDelivered", {
            addresses: send.failedRecipients.join(", "),
          })}
        </p>
      ) : null}
    </div>
  );
};

const InvoiceSendRow = ({
  send,
  workspaceId,
  invoiceId,
  sendControl,
}: InvoiceSendsSectionProps & { send: InvoiceSend }) => {
  const t = useTranslations("billing.invoices.sending");
  const rootT = useTranslations();
  const queryClient = useQueryClient();

  const revoke = useMutation({
    mutationFn: resourceMutation({
      mutation: "revokeInvoiceSend",
      queryClient,
      mutationFn: async ({
        workspaceId: mutationWorkspaceId,
      }: {
        workspaceId: string;
      }) =>
        await invokeCapability("invoices.sends.revoke", async (request) =>
          unwrapApiResponse(
            await api
              .invoices({
                workspaceId: toSafeId<"workspace">(mutationWorkspaceId),
              })({ invoiceId: toSafeId<"invoice">(invoiceId) })
              .sends({ sendId: toSafeId<"invoiceSend">(send.id) })
              .revoke.post({}, request),
          ),
        ),
    }),
    onSuccess: async () => {
      stellaToast.add({ type: "success", title: t("revoked") });
      await queryClient.invalidateQueries({
        queryKey: invoicesKeys.all(workspaceId),
      });
    },
    onError: (error) => {
      notifyUserError(error, rootT("errors.actionFailed"));
    },
  });

  return (
    <li className="flex flex-col gap-2 px-4 py-3 sm:flex-row sm:items-start sm:justify-between">
      <InvoiceSendSummary send={send} />
      <div className="flex shrink-0 items-center gap-2">
        {send.linkStatus === "active" ? (
          <AlertDialog>
            <AlertDialogTrigger
              nativeButton
              render={
                <Button loading={revoke.isPending} size="sm" variant="ghost">
                  {t("revoke")}
                </Button>
              }
            />
            <AlertDialogPopup>
              <AlertDialogHeader>
                <AlertDialogTitle>{t("revokeTitle")}</AlertDialogTitle>
                <AlertDialogDescription>
                  {t("revokeConfirm")}
                </AlertDialogDescription>
              </AlertDialogHeader>
              <AlertDialogFooter>
                <AlertDialogClose render={<Button variant="ghost" />}>
                  {rootT("common.cancel")}
                </AlertDialogClose>
                <AlertDialogClose
                  render={
                    <Button
                      onClick={() => revoke.mutate({ workspaceId })}
                      variant="destructive"
                    />
                  }
                >
                  {t("revoke")}
                </AlertDialogClose>
              </AlertDialogFooter>
            </AlertDialogPopup>
          </AlertDialog>
        ) : null}
        {sendControl.type === "available" ? (
          <InvoiceActionButton
            onClick={() => sendControl.onSendAgain(send.recipients)}
            size="sm"
            variant="outline"
          >
            <SendIcon className="size-3.5" />
            {t("sendAgain")}
          </InvoiceActionButton>
        ) : null}
      </div>
    </li>
  );
};
