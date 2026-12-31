import {
  queryOptions,
  useMutation,
  useQuery,
  useQueryClient,
} from "@tanstack/react-query";
import type { UseQueryResult } from "@tanstack/react-query";
import { useLocation } from "@tanstack/react-router";
import { panic, Result } from "better-result";
import { useTranslations } from "use-intl";

import { Temporal } from "@stll/time";
import { Button } from "@stll/ui/button";
import { DownloadIcon } from "@stll/ui/icons";
import { List } from "@stll/ui/list-shell";

import { CopyControl } from "@/components/copy-control";
import { focusHeading } from "@/components/focus-heading";
import { MessagePage } from "@/components/message-page";
import { PageMain } from "@/components/page-main";
import { useFormatter } from "@/i18n/formatting-context";
import { invoiceLinkDownload, invoiceLinkView } from "@/lib/api";
import { STALE_TIME } from "@/lib/consts";
import { detached } from "@/lib/detached";
import { notifyUserError } from "@/lib/errors/user-toast";
import { pageTitleLiteral } from "@/lib/page-title";
import { downloadFile } from "@/lib/utils";
import { resourceMutation } from "@/lib/workspace-realtime";
import { resourceQueryOptions } from "@/lib/workspaces/resource-query-options";

import {
  invoiceLinkFailure,
  invoiceLinkTokenFromHash,
  qrImageSource,
} from "./-invoice-link.logic";
import type { InvoiceLinkFile } from "./-invoice-link.logic";
import {
  InvoiceFact,
  InvoiceFactGroup,
  InvoiceLinkShell,
  InvoiceSummaryPending,
  InvoiceSummaryShape,
} from "./-invoice-link.pending";

const viewInvoice = invoiceLinkView.open;

type InvoiceLinkView = Awaited<ReturnType<typeof viewInvoice>>;

/**
 * The link's summary, amount due and payment request. Each view is audited and
 * rate limited, so repeat renders reuse it for a minute; a later revisit or
 * refocus reads the current balance instead of a cached one.
 */
export const invoiceLinkViewOptions = (
  token: string | null,
  view: typeof viewInvoice = viewInvoice,
) =>
  resourceQueryOptions(
    queryOptions({
      queryKey: ["invoice-link", token],
      enabled: token !== null,
      retry: false,
      staleTime: STALE_TIME.ONE.MINUTE,
      queryFn: async () => (token === null ? null : await view(token)),
    }),
    // A public link reads by its token, outside any member session.
    { type: "independent" },
  );

const downloadInvoiceFile = async (
  token: string,
  file: InvoiceLinkFile,
  fileName: string,
) => {
  const opened = await Result.tryPromise(
    async () => await invoiceLinkDownload.open({ token, file }),
  );
  if (opened.isOk()) {
    downloadFile(opened.value, fileName, "non-word");
  }
  return opened;
};

/** The invoice a link opens, read with the token in its fragment. */
export function InvoiceLinkPage() {
  const token = useLocation({
    select: (location) => invoiceLinkTokenFromHash(location.hash),
  });
  const invoice = useQuery(invoiceLinkViewOptions(token));

  return <InvoiceLinkBody invoice={invoice} token={token} />;
}

const InvoiceLinkBody = ({
  token,
  invoice,
}: {
  token: string | null;
  invoice: UseQueryResult<InvoiceLinkView | null>;
}) => {
  if (token === null) {
    return <InvoiceLinkUnavailable reason="unavailable" />;
  }
  if (invoice.isPending) {
    return (
      <InvoiceLinkShell>
        <InvoiceSummaryPending />
      </InvoiceLinkShell>
    );
  }
  if (invoice.isError) {
    return (
      <InvoiceLinkUnavailable
        onRetry={() => {
          detached(invoice.refetch(), "invoice-link.retry");
        }}
        reason={invoiceLinkFailure(invoice.error)}
      />
    );
  }
  if (invoice.data === null) {
    return <InvoiceLinkUnavailable reason="unavailable" />;
  }
  return (
    <InvoiceLinkShell>
      <InvoiceSummary invoice={invoice.data} token={token} />
    </InvoiceLinkShell>
  );
};

/** A link that ended has no way on but the sender, whom the line names. */
const InvoiceLinkUnavailable = ({
  onRetry,
  reason,
}: {
  onRetry?: () => void;
  reason: ReturnType<typeof invoiceLinkFailure>;
}) => {
  const t = useTranslations();
  const title = t(`invoiceLink.failure.${reason}.title`);
  return (
    <PageMain>
      <title>{pageTitleLiteral(title)}</title>
      <MessagePage
        actions={
          onRetry === undefined || reason === "unavailable" ? undefined : (
            <Button onClick={onRetry}>{t("common.tryAgain")}</Button>
          )
        }
        description={t(`invoiceLink.failure.${reason}.body`)}
        headingRef={focusHeading}
        title={title}
      />
    </PageMain>
  );
};

export const InvoiceSummary = ({
  invoice,
  token,
}: {
  invoice: InvoiceLinkView;
  token: string;
}) => {
  const t = useTranslations("invoiceLink");
  const rootT = useTranslations();
  const format = useFormatter();
  const queryClient = useQueryClient();
  const openFile = resourceMutation({
    mutation: "openInvoiceLinkFile",
    queryClient,
    scope: { type: "public-token" },
    mutationFn: async ({
      file,
      fileName,
    }: {
      file: InvoiceLinkFile;
      fileName: string;
    }) => await downloadInvoiceFile(token, file, fileName),
  });
  const download = useMutation({
    mutationFn: openFile,
    onSuccess: (result) => {
      if (result.isErr()) {
        notifyUserError(result.error, t("downloadFailed"));
      }
    },
    onError: (error) => notifyUserError(error, t("downloadFailed")),
  });
  const { eInvoice } = invoice.files;

  const { payment } = invoice;
  const total = invoice.totals.at(-1);
  // What is due stands in the title; it joins the facts only where payments
  // or credits make it differ from the total.
  const partlySettled =
    payment !== null && payment.amountDue.value !== total?.value;
  const facts = [
    ...(invoice.buyer === null ? [] : [invoice.buyer]),
    ...invoice.meta,
    ...invoice.totals,
    ...(partlySettled ? [payment.amountDue] : []),
  ];
  const inInvoiceLanguage = { dir: invoice.dir, lang: invoice.language };
  const statement = settlementStatement(invoice, t);

  return (
    <InvoiceSummaryShape
      expiry={t("validUntil", {
        date: format.dateTime(
          Temporal.Instant.from(invoice.expiresAt).epochMilliseconds,
          { dateStyle: "long" },
        ),
      })}
      facts={
        <InvoiceFactGroup
          title={
            statement === null && payment === null ? undefined : (
              <span {...inInvoiceLanguage}>{invoice.title}</span>
            )
          }
        >
          <List {...inInvoiceLanguage}>
            {facts.map((field) => (
              <InvoiceFact
                key={field.label}
                label={field.label}
                value={field.value}
              />
            ))}
          </List>
          {invoice.refunded && (
            <p className="text-muted-foreground px-1 text-sm tabular-nums">
              {rootT("billing.refunds.summary", { amount: invoice.refunded })}
            </p>
          )}
        </InvoiceFactGroup>
      }
      files={
        <>
          {eInvoice === null ? null : (
            <Button
              loading={
                download.isPending && download.variables.file === "e_invoice"
              }
              onClick={() =>
                download.mutate({
                  file: "e_invoice",
                  fileName: eInvoice.fileName,
                })
              }
              variant="ghost"
            >
              {t(`downloadEInvoice.${eInvoice.format}`)}
            </Button>
          )}
          <Button
            loading={download.isPending && download.variables.file === "pdf"}
            onClick={() =>
              download.mutate({
                file: "pdf",
                fileName: invoice.files.pdf.fileName,
              })
            }
          >
            <DownloadIcon />
            {rootT("templates.downloadPdf")}
          </Button>
        </>
      }
      line={
        statement?.line ??
        (payment === null || payment.dueBy === null ? null : (
          <span {...inInvoiceLanguage}>
            {payment.dueBy.label} {payment.dueBy.value}
          </span>
        ))
      }
      payment={
        payment === null ? null : (
          <PaymentRequest {...inInvoiceLanguage} payment={payment} />
        )
      }
      seller={<span {...inInvoiceLanguage}>{invoice.seller}</span>}
      title={
        statement?.title ??
        (payment === null ? (
          <span {...inInvoiceLanguage}>{invoice.title}</span>
        ) : (
          <span className="tabular-nums" {...inInvoiceLanguage}>
            <span className="sr-only">{payment.amountDue.label} </span>
            {payment.amountDue.value}
          </span>
        ))
      }
    />
  );
};

/** Why nothing is due, or null while something is. */
const settlementStatement = (
  { settlement }: InvoiceLinkView,
  t: ReturnType<typeof useTranslations<"invoiceLink">>,
): { title: string; line: string | null } | null => {
  switch (settlement.kind) {
    case "open":
      return null;
    case "paid":
      return { title: t("paid"), line: null };
    case "credited":
      return { title: t("credited"), line: t("creditedDescription") };
    case "overpaid":
      return {
        title: t("overpaid", { amount: settlement.refund }),
        line: t("overpaidDescription"),
      };
    default:
      settlement satisfies never;
      return panic("Unhandled invoice settlement");
  }
};

/** Where to send the money, each value ready to copy, and the QR code. */
const PaymentRequest = ({
  dir,
  lang,
  payment,
}: {
  dir: InvoiceLinkView["dir"];
  lang: string;
  payment: NonNullable<InvoiceLinkView["payment"]>;
}) => {
  const t = useTranslations();
  if (payment.details.length === 0 && payment.qrSvg === null) {
    return null;
  }
  return (
    <InvoiceFactGroup
      title={
        <span dir={dir} lang={lang}>
          {payment.label}
        </span>
      }
    >
      <div className="bg-background ring-border divide-border flex overflow-hidden rounded-xl ring-1 max-sm:flex-col max-sm:divide-y sm:divide-x">
        {payment.details.length > 0 && (
          <ul
            className="divide-border min-w-0 flex-1 divide-y"
            dir={dir}
            lang={lang}
          >
            {payment.details.map(({ label, value }) => (
              <InvoiceFact
                copy={
                  <CopyControl
                    accessibleLabel={`${t("common.copy")}: ${label}`}
                    iconOnly
                    label={t("common.copy")}
                    size="icon-sm"
                    text={value}
                    variant="ghost"
                  />
                }
                key={label}
                label={label}
                value={<span dir="ltr">{value}</span>}
              />
            ))}
          </ul>
        )}
        {payment.qrSvg !== null && (
          <div className="flex items-center justify-center p-3">
            <img
              alt={t("invoiceLink.paymentQr")}
              className="size-28 rounded-md"
              src={qrImageSource(payment.qrSvg)}
            />
          </div>
        )}
      </div>
    </InvoiceFactGroup>
  );
};
