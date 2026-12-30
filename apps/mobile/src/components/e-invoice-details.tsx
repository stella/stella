import type { ReactNode } from "react";

import { panic } from "better-result";
import { useWindowDimensions, View } from "react-native";
import { useFormatter, useTranslations } from "use-intl";

import { isolatedText } from "@stll/api-contract/display-name";
import type {
  E_INVOICE_DOCUMENT_TYPES,
  E_INVOICE_IDENTIFIER_KINDS,
  E_INVOICE_SYNTAXES,
  EInvoice,
  EInvoicePreview,
} from "@stll/api-contract/e-invoice";
import {
  eInvoiceIdentifierScheme,
  eInvoiceQuantityCount,
  eInvoiceUnit,
  type EInvoiceUnitName,
} from "@stll/api-contract/e-invoice-codes";
import { Text } from "@stll/ui/text";

import { FilePartList } from "@/components/file-part-list";

type Syntax = (typeof E_INVOICE_SYNTAXES)[number];

/** Format names are proper names and stay as their specifications write them. */
const SYNTAX_LABELS = {
  cii: "CII",
  fatturaPA: "FatturaPA",
  isdoc: "ISDOC",
  ubl: "UBL",
} as const satisfies Record<Syntax, string>;

const IDENTIFIER_KIND_LABELS = {
  other: "otherIdentifier",
  registration: "registrationNumber",
  tax: "taxId",
  vat: "vatId",
} as const satisfies Record<
  (typeof E_INVOICE_IDENTIFIER_KINDS)[number],
  string
>;

// The select keys the document title's message branches on.
const DOCUMENT_TYPES = {
  advance: "advance",
  creditNote: "creditNote",
  debitNote: "debitNote",
  invoice: "invoice",
  other: "other",
} as const satisfies {
  [Type in (typeof E_INVOICE_DOCUMENT_TYPES)[number]]: Type;
};

const TOTAL_LABELS = [
  ["netAmount", "netTotal"],
  ["taxAmount", "taxTotal"],
  ["grossAmount", "grossTotal"],
  ["prepaidAmount", "prepaidAmount"],
  ["payableAmount", "payableAmount"],
] as const satisfies readonly (readonly [keyof EInvoice["totals"], string])[];

const UNIT_LABELS = {
  unit: "units.unit",
  hour: "units.hour",
  day: "units.day",
  week: "units.week",
  month: "units.month",
  year: "units.year",
} as const satisfies Record<EInvoiceUnitName, string>;

type Row = { readonly label: string; readonly value: string | null };

/**
 * Quantities with their units, and identifiers with their labels, as the web
 * preview writes them: common units in words, measures as symbols, known
 * identifier schemes by name.
 */
const useInvoiceWording = () => {
  const t = useTranslations("eInvoice");
  const quantity = (value: string, unitCode: string | null) => {
    if (unitCode === null) {
      return value;
    }
    const unit = eInvoiceUnit(unitCode);
    const count = eInvoiceQuantityCount(value);
    return unit.type === "named" && count !== null
      ? t(UNIT_LABELS[unit.name], { count, quantity: value })
      : t("quantityWithUnit", {
          quantity: value,
          unit: unit.type === "symbol" ? unit.symbol : unitCode,
        });
  };
  const identifierLabel = (
    identifier: EInvoice["seller"]["identifiers"][number],
  ) => {
    const kind = t(IDENTIFIER_KIND_LABELS[identifier.kind]);
    const scheme = eInvoiceIdentifierScheme(identifier);
    switch (scheme.type) {
      case "none":
        return kind;
      case "named":
        return identifier.kind === "other"
          ? scheme.name
          : t("identifierWithScheme", { kind, scheme: scheme.name });
      case "code":
        return t("identifierWithScheme", { kind, scheme: scheme.code });
      default:
        scheme satisfies never;
        return panic("Unhandled identifier scheme");
    }
  };
  return { identifierLabel, quantity };
};

/**
 * What the file lists without ids (lines, notes, a batch's invoices) is keyed
 * by its content and the how-manieth time that content repeats.
 */
const keyed = <Item,>(
  items: readonly Item[],
  identity: (item: Item) => unknown = (item) => item,
) => {
  const seen = new Map<string, number>();
  return items.map((item) => {
    const content = JSON.stringify(identity(item));
    const occurrence = (seen.get(content) ?? 0) + 1;
    seen.set(content, occurrence);
    return { item, key: `${content}#${occurrence}` };
  });
};

/** Label and value pairs, leaving out what the file does not state. */
const Rows = ({ rows }: { rows: readonly Row[] }) => (
  <View className="gap-1">
    {keyed(rows).flatMap(({ item: { label, value }, key }) =>
      value === null
        ? []
        : [
            <View className="flex-row flex-wrap gap-x-2" key={key}>
              <Text variant="caption">{label}</Text>
              <Text className="shrink" selectable variant="label">
                {value}
              </Text>
            </View>,
          ],
    )}
  </View>
);

const Section = ({
  children,
  title,
}: {
  children: ReactNode;
  title: string;
}) => (
  <View className="gap-2">
    <Text accessibilityRole="header" variant="section">
      {title}
    </Text>
    {children}
  </View>
);

const useAmounts = (currency: string | null) => {
  const t = useTranslations("eInvoice");
  const amount = (value: string | null) =>
    value === null || currency === null
      ? value
      : t("amountWithCurrency", { amount: value, currency });
  const rate = (value: string | null, category: string | null) => {
    if (value === null) {
      return category;
    }
    return category === null
      ? t("ratePercent", { rate: value })
      : t("ratePercentWithCategory", { category, rate: value });
  };
  return { amount, rate };
};

const InvoiceField = ({
  heading = false,
  label,
  children,
}: {
  heading?: boolean;
  label: string;
  children: ReactNode;
}) => {
  const { width, fontScale } = useWindowDimensions();
  const stacked = width / fontScale < 350;
  return (
    <View className={stacked ? "gap-1 py-2" : "flex-row gap-2 py-3"}>
      <Text
        accessibilityRole={heading ? "header" : undefined}
        variant="caption"
        style={stacked ? undefined : { width: 86 }}
      >
        {label}
      </Text>
      <View
        className={stacked ? "items-start gap-1" : "flex-1 items-start gap-1"}
      >
        {children}
      </View>
    </View>
  );
};

const PartyDetails = ({
  party,
  title,
}: {
  party: EInvoice["seller"];
  title: string;
}) => {
  const { identifierLabel } = useInvoiceWording();
  if (
    party.name === null &&
    party.identifiers.length === 0 &&
    party.address.length === 0
  ) {
    return null;
  }
  return (
    <InvoiceField heading label={title}>
      {party.name !== null && (
        <Text selectable variant="rowTitle">
          {party.name}
        </Text>
      )}
      {party.identifiers.length > 0 && (
        <Rows
          rows={party.identifiers.map((identifier) => ({
            label: identifierLabel(identifier),
            value: identifier.value,
          }))}
        />
      )}
      {party.address.length > 0 && (
        <Text selectable variant="caption">
          {party.address.join(", ")}
        </Text>
      )}
    </InvoiceField>
  );
};

const InvoiceDetails = ({
  count,
  invoice,
  position,
}: {
  count: number;
  invoice: EInvoice;
  position: number;
}) => {
  const t = useTranslations("eInvoice");
  const { amount, rate } = useAmounts(invoice.currency);
  const { quantity } = useInvoiceWording();
  const documentType = DOCUMENT_TYPES[invoice.documentType];
  const format = useFormatter();
  const day = (raw: string) => {
    if (
      raw.length !== 10 ||
      raw.startsWith("0000-") ||
      !/^\d{4}-\d{2}-\d{2}$/u.test(raw)
    ) {
      return raw;
    }
    const date = new Date(raw);
    if (
      !Number.isFinite(date.getTime()) ||
      !date.toISOString().startsWith(raw)
    ) {
      return raw;
    }
    return format.dateTime(date, {
      dateStyle: "long",
      timeZone: "UTC",
      calendar: "gregory",
    });
  };
  const payable = amount(invoice.totals.payableAmount);
  const totals = TOTAL_LABELS.flatMap(([key, label]) => {
    const value = amount(invoice.totals[key]);
    return value === null ? [] : [{ key, label: t(label), value }];
  });
  const reference = invoice.settlementReference ?? null;
  const payments = keyed(invoice.payments)
    .map(({ item: payment, key }) => ({
      key,
      rows: [
        { label: t("paymentMeansCode"), value: payment.meansCode },
        {
          label: t("paymentDueDate"),
          value: payment.dueDate === null ? null : day(payment.dueDate),
        },
        { label: t("paymentAmount"), value: amount(payment.amount) },
        { label: t("iban"), value: payment.iban },
        { label: t("bic"), value: payment.bic },
        { label: t("accountNumber"), value: payment.accountNumber },
        { label: t("bankCode"), value: payment.bankCode },
        { label: t("paymentReference"), value: payment.reference },
      ],
    }))
    .filter(({ rows }) => rows.some(({ value }) => value !== null));

  return (
    <View className="gap-4">
      <View className="gap-1">
        {count > 1 && (
          <Text variant="caption">
            {t("batchPosition", { count, position })}
          </Text>
        )}
        <Text
          accessibilityRole="header"
          selectable
          variant={payable === null ? "headline" : "caption"}
        >
          {invoice.number === null
            ? t("documentTitle", { documentType })
            : t("documentTitleNumbered", {
                documentType,
                number: isolatedText(invoice.number),
              })}
        </Text>

        {payable !== null ? (
          <Text
            accessibilityLabel={t("payableAmount")}
            accessibilityValue={{ text: payable }}
            selectable
            className="self-start"
            variant="display"
          >
            {payable}
          </Text>
        ) : null}
        {invoice.dueDate !== null ? (
          <Text selectable>
            {t("dueOn", { date: isolatedText(day(invoice.dueDate)) })}
          </Text>
        ) : null}
      </View>
      <View className="border-border border-t border-b py-1">
        <PartyDetails party={invoice.seller} title={t("supplier")} />
        <PartyDetails party={invoice.buyer} title={t("customer")} />
        {invoice.issueDate !== null ? (
          <InvoiceField label={t("issueDate")}>
            <Text selectable variant="rowTitle">
              {day(invoice.issueDate)}
            </Text>
          </InvoiceField>
        ) : null}
        {invoice.taxPointDate !== null ? (
          <InvoiceField label={t("taxPointDate")}>
            <Text selectable variant="rowTitle">
              {day(invoice.taxPointDate)}
            </Text>
          </InvoiceField>
        ) : null}
        {invoice.currency !== null && payable === null ? (
          <InvoiceField label={t("currency")}>
            <Text selectable variant="rowTitle">
              {invoice.currency}
            </Text>
          </InvoiceField>
        ) : null}
      </View>
      {invoice.lines.length > 0 && (
        <Section title={t("lineItems")}>
          {keyed(invoice.lines).map(({ item: line, key }) => (
            <View className="border-border gap-1 border-b pb-2" key={key}>
              {line.description !== null && (
                <Text selectable>{line.description}</Text>
              )}
              <Rows
                rows={[
                  { label: t("lineId"), value: line.id },
                  {
                    label: t("quantity"),
                    value:
                      line.quantity === null
                        ? null
                        : quantity(line.quantity, line.unitCode),
                  },
                  {
                    label: t("unitPrice"),
                    // The price is for this quantity, when the file states it.
                    value:
                      line.unitPrice === null || line.priceBasis === null
                        ? amount(line.unitPrice)
                        : `${amount(line.unitPrice) ?? ""} / ${quantity(
                            line.priceBasis.quantity,
                            line.priceBasis.unitCode,
                          )}`,
                  },
                  {
                    label: t("vat"),
                    value: rate(line.vatRate, line.vatCategory),
                  },
                  { label: t("netAmount"), value: amount(line.netAmount) },
                ]}
              />
            </View>
          ))}
          {invoice.lineCount > invoice.lines.length && (
            <Text variant="caption">
              {t("linesShown", {
                count: invoice.lineCount,
                shown: invoice.lines.length,
              })}
            </Text>
          )}
        </Section>
      )}
      {invoice.vatBreakdown.length > 0 && (
        <Section title={t("vatBreakdown")}>
          {keyed(invoice.vatBreakdown).map(({ item: row, key }) => (
            <Rows
              key={key}
              rows={[
                { label: t("vat"), value: rate(row.rate, row.category) },
                { label: t("taxableAmount"), value: amount(row.taxableAmount) },
                { label: t("taxAmount"), value: amount(row.taxAmount) },
                { label: t("exemptionReason"), value: row.exemptionReason },
              ]}
            />
          ))}
        </Section>
      )}
      {totals.length > 0 ? (
        <View>
          {totals.map(({ key, label, value }, index) => {
            const due = key === "payableAmount";
            return (
              <View
                key={key}
                className={
                  due
                    ? "border-border flex-row flex-wrap justify-between gap-2 border-t py-2"
                    : "flex-row flex-wrap justify-between gap-2 py-2"
                }
              >
                <Text
                  accessibilityRole={index === 0 ? "header" : undefined}
                  accessibilityLabel={
                    index === 0 ? `${t("totals")}\n${label}` : label
                  }
                  variant={due ? "rowTitle" : "body"}
                >
                  {label}
                </Text>
                <View
                  style={{
                    flexGrow: 1,
                    alignItems: "flex-end",
                    maxWidth: "100%",
                  }}
                >
                  <Text selectable variant={due ? "rowTitle" : "body"}>
                    {value}
                  </Text>
                </View>
              </View>
            );
          })}
        </View>
      ) : null}
      {(reference !== null || payments.length > 0) && (
        <Section title={t("paymentDetails")}>
          {reference !== null && (
            <Rows rows={[{ label: t("paymentReference"), value: reference }]} />
          )}
          {payments.map(({ key, rows }) => (
            <Rows key={key} rows={rows} />
          ))}
        </Section>
      )}
      {invoice.notes.length > 0 && (
        <Section title={t("notes")}>
          {keyed(invoice.notes).map(({ item: note, key }) => (
            <Text key={key} selectable>
              {note}
            </Text>
          ))}
        </Section>
      )}
    </View>
  );
};

/**
 * A structured invoice as its file states it: amounts and codes verbatim, nothing
 * recomputed. Its attached files are listed as every container lists its
 * parts.
 */
export const EInvoiceDetails = ({ preview }: { preview: EInvoicePreview }) => {
  const t = useTranslations("eInvoice");
  const syntax = SYNTAX_LABELS[preview.syntax];
  return (
    <View className="gap-6">
      {keyed(preview.invoices, (invoice) => [
        invoice.documentType,
        invoice.number,
        invoice.issueDate,
      ]).map(({ item: invoice, key }, index) => (
        <InvoiceDetails
          count={preview.invoices.length}
          invoice={invoice}
          key={key}
          position={index + 1}
        />
      ))}
      <FilePartList
        items={preview.attachments.map(({ description, ...attachment }) => ({
          ...attachment,
          detail: description,
        }))}
      />
      <Text className="self-start" variant="caption">
        {preview.version === null
          ? syntax
          : t("formatVersion", { format: syntax, version: preview.version })}
      </Text>
    </View>
  );
};
