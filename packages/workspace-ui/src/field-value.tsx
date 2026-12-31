import { panic, Result } from "better-result";
import { Temporal } from "temporal-polyfill/full";
import { useTranslations } from "use-intl";

import { formatMoneyCents } from "@stll/money";
import { BidiText } from "@stll/ui/bidi-text";
import { SquareMinusIcon } from "@stll/ui/icons";
import { Skeleton } from "@stll/ui/skeleton";
import { TruncatedText } from "@stll/ui/truncated-text";
import { cn } from "@stll/ui/utils";

import { emptyColor, resolveOptionColor } from "./colors";
import {
  getClipFieldValueLabel,
  summarizeRecordField,
} from "./field-value-logic";
import { useFormatter, useFormattingLocale } from "./formatting";
import type { GenericProperty, WorkspaceFieldContent } from "./types";

export type FieldValueVariant = "default" | "table" | "kanban";

type PropertyContentType = GenericProperty["content"]["type"];

type FieldValueProps = {
  content: WorkspaceFieldContent | undefined;
  property: GenericProperty;
  pendingPreview?: string | null | undefined;
  variant?: FieldValueVariant;
};

export const FieldValue = ({
  content,
  property,
  pendingPreview,
  variant,
}: FieldValueProps) => {
  const resolvedVariant = variant ?? "default";

  if (!content) {
    return resolvedVariant === "table" ? null : (
      <EmptyFieldValue variant={resolvedVariant} />
    );
  }

  if (content.type === "pending") {
    return (
      <PendingFieldValue
        contentType={property.content.type}
        preview={pendingPreview}
        variant={resolvedVariant}
      />
    );
  }

  if (content.type === "error") {
    return <ErrorFieldValue variant={resolvedVariant} />;
  }

  if (content.type === "unsupported") {
    return <UnsupportedFieldValue variant={resolvedVariant} />;
  }

  if (content.type === "file") {
    return <FileFieldValue content={content} variant={resolvedVariant} />;
  }

  if (content.type === "text") {
    return <TextFieldValue content={content} variant={resolvedVariant} />;
  }

  if (content.type === "date") {
    return (
      <DateFieldValue
        content={content}
        property={property}
        variant={resolvedVariant}
      />
    );
  }

  if (content.type === "int") {
    return <IntFieldValue content={content} variant={resolvedVariant} />;
  }

  if (content.type === "money") {
    return <MoneyFieldValue content={content} variant={resolvedVariant} />;
  }

  if (content.type === "person") {
    return <PersonFieldValue content={content} variant={resolvedVariant} />;
  }

  if (content.type === "single-select") {
    return (
      <SelectFieldValue
        property={property}
        value={content.value}
        variant={resolvedVariant}
      />
    );
  }

  if (content.type === "multi-select") {
    return (
      <MultiSelectFieldValue
        property={property}
        value={content.value}
        variant={resolvedVariant}
      />
    );
  }

  if (content.type === "record") {
    return <RecordFieldValue content={content} variant={resolvedVariant} />;
  }

  return <ClipFieldValue content={content} variant={resolvedVariant} />;
};

export const RecordFieldValue = ({
  content,
  variant,
}: {
  content: Extract<WorkspaceFieldContent, { type: "record" }>;
  variant: FieldValueVariant;
}) => {
  const t = useTranslations();
  const locale = useFormattingLocale();
  if (variant === "kanban") {
    return null;
  }
  const summary = summarizeRecordField(
    content.state,
    ({ amountMinor, currency }) =>
      formatMoneyCents({ amountCents: amountMinor, currency, locale }),
  );
  const className = variant === "table" ? undefined : "text-sm";
  switch (summary.type) {
    case "text":
      return (
        <TruncatedText
          className={className}
          lines={2}
          render={<BidiText as="span" />}
        >
          {summary.text}
        </TruncatedText>
      );
    case "records":
      return (
        <TruncatedText className={className} lines={2}>
          {t("workspaces.fields.recordCount", { count: summary.count })}
        </TruncatedText>
      );
    case "choose":
      return (
        <TruncatedText
          className={cn(className, "text-warning-foreground italic")}
          lines={2}
        >
          {t("workspaces.fields.recordChoose", { count: summary.count })}
        </TruncatedText>
      );
    case "needs-review":
      return (
        <TruncatedText
          className={cn(className, "text-warning-foreground italic")}
          lines={2}
        >
          {t("workspaces.table.flags.needsReview")}
        </TruncatedText>
      );
    case "not-found":
      return (
        <TruncatedText
          className={cn(className, "text-muted-foreground italic")}
          lines={2}
        >
          {t("workspaces.fields.recordNotFound")}
        </TruncatedText>
      );
    default:
      summary satisfies never;
      return panic("Unknown record field summary");
  }
};

export const IntFieldValue = ({
  content,
  variant,
}: {
  content: Extract<WorkspaceFieldContent, { type: "int" }>;
  variant?: FieldValueVariant;
}) => {
  const format = useFormatter();

  return (
    <NumericFieldText variant={variant ?? "default"}>
      {formatIntFieldValue({ content, format })}
    </NumericFieldText>
  );
};

type FormatIntFieldValueParams = {
  content: Extract<WorkspaceFieldContent, { type: "int" }>;
  format: ReturnType<typeof useFormatter>;
};

/**
 * An int with a currency renders as that currency when the code is one
 * `Intl` knows, else as the number followed by the raw code.
 */
export const formatIntFieldValue = ({
  content,
  format,
}: FormatIntFieldValueParams): string => {
  const { currency } = content;

  if (!currency) {
    return format.number(content.value);
  }

  return Result.try(() =>
    format.number(content.value, {
      style: "currency",
      currency,
      minimumFractionDigits: 0,
    }),
  ).unwrapOr(`${format.number(content.value)} ${currency}`);
};

export const MoneyFieldValue = ({
  content,
  variant,
}: {
  content: Extract<WorkspaceFieldContent, { type: "money" }>;
  variant?: FieldValueVariant;
}) => {
  const locale = useFormattingLocale();
  const resolvedVariant = variant ?? "default";

  return (
    <NumericFieldText variant={resolvedVariant}>
      {formatMoneyCents({
        amountCents: content.amountCents,
        currency: content.currency,
        locale,
      })}
    </NumericFieldText>
  );
};

export const PersonFieldValue = ({
  content,
  variant,
}: {
  content: Extract<WorkspaceFieldContent, { type: "person" }>;
  variant?: FieldValueVariant;
}) => {
  const resolvedVariant = variant ?? "default";

  return (
    <span
      className={cn(
        "flex max-w-full min-w-0 items-center",
        resolvedVariant === "kanban"
          ? "text-muted-foreground bg-muted/60 gap-1 rounded-sm px-1.5 py-0.5 text-xs leading-none"
          : "gap-1.5 text-sm",
      )}
    >
      <PersonAvatar image={content.image} name={content.name} />
      <TruncatedText>{content.name}</TruncatedText>
    </span>
  );
};

/**
 * The person's picture, or their initial when there is none. Deliberately not
 * the app's user avatar: a person field names someone who may not be a
 * workspace member at all, so there is no account to render.
 */
export const PersonAvatar = ({
  image,
  name,
}: {
  image: string | null;
  name: string;
}) => {
  if (image) {
    return (
      <img
        alt=""
        className="size-4 shrink-0 rounded-full object-cover"
        loading="lazy"
        referrerPolicy="no-referrer"
        src={image}
      />
    );
  }

  return (
    <span
      aria-hidden
      className="bg-muted text-muted-foreground flex size-4 shrink-0 items-center justify-center rounded-full text-(length:--avatar-initials-2xs)"
    >
      {firstGrapheme(name).toUpperCase()}
    </span>
  );
};

/**
 * The first character of a name, as a reader sees it: a spread over a string
 * yields code points, which splits an emoji or a combining mark in half.
 */
const firstGrapheme = (value: string): string => {
  const segmenter = new Intl.Segmenter(undefined, {
    granularity: "grapheme",
  });
  return [...segmenter.segment(value)].at(0)?.segment ?? "?";
};

export const EmptyFieldValue = ({
  variant,
}: {
  variant: FieldValueVariant;
}) => {
  if (variant === "kanban") {
    return null;
  }

  return <span className="text-muted-foreground text-sm">—</span>;
};

const PendingFieldValue = ({
  contentType,
  preview,
  variant,
}: {
  contentType: PropertyContentType;
  preview: string | null | undefined;
  variant: FieldValueVariant;
}) => {
  const t = useTranslations();
  const trimmedPreview = preview?.trim();
  const hasPreview = trimmedPreview !== undefined && trimmedPreview.length > 0;

  if (variant === "kanban") {
    return null;
  }

  if (variant === "table") {
    return (
      <div
        aria-busy="true"
        aria-label={t("workspaces.fields.calculating")}
        className="flex min-w-0 flex-col gap-1"
        role="status"
      >
        {hasPreview ? (
          <>
            <TruncatedText lines={2} render={<BidiText as="span" />}>
              {trimmedPreview}
            </TruncatedText>
            {/* The preview is the value so far; the trailing line is the rest
                of it still arriving. */}
            <Skeleton className="h-2.5 w-2/5" />
          </>
        ) : (
          <PendingSkeleton contentType={contentType} />
        )}
      </div>
    );
  }

  return (
    <span
      aria-busy="true"
      className="text-muted-foreground text-sm"
      role="status"
    >
      {t("workspaces.fields.calculating")}
    </span>
  );
};

export const ErrorFieldValue = ({
  variant,
}: {
  variant: FieldValueVariant;
}) => {
  const t = useTranslations();

  if (variant === "kanban") {
    return null;
  }

  return (
    <TruncatedText className="text-destructive text-sm italic" lines={2}>
      {t("workspaces.fields.errored")}
    </TruncatedText>
  );
};

export const UnsupportedFieldValue = ({
  variant,
}: {
  variant: FieldValueVariant;
}) => {
  const t = useTranslations();

  if (variant === "kanban") {
    return null;
  }

  return (
    <TruncatedText className="text-muted-foreground text-sm italic" lines={2}>
      {t("workspaces.fields.formatNotSupported")}
    </TruncatedText>
  );
};

const FileFieldValue = ({
  content,
  variant,
}: {
  content: Extract<WorkspaceFieldContent, { type: "file" }>;
  variant: FieldValueVariant;
}) => {
  if (variant === "kanban") {
    return null;
  }

  if (variant === "table") {
    return (
      <TruncatedText render={<BidiText as="span" />}>
        {content.fileName}
      </TruncatedText>
    );
  }

  return (
    <BidiText as="span" className="text-sm">
      {content.fileName}
    </BidiText>
  );
};

const TextFieldValue = ({
  content,
  variant,
}: {
  content: Extract<WorkspaceFieldContent, { type: "text" }>;
  variant: FieldValueVariant;
}) => {
  if (variant === "kanban") {
    if (!content.value.trim()) {
      return null;
    }

    return (
      <TruncatedText
        className="text-muted-foreground basis-full text-xs leading-4"
        lines={2}
        render={<BidiText as="span" />}
      >
        {content.value}
      </TruncatedText>
    );
  }

  return (
    <TruncatedText
      className={variant === "table" ? undefined : "text-sm"}
      lines={2}
      render={<BidiText as="span" />}
    >
      {content.value}
    </TruncatedText>
  );
};

const DateFieldValue = ({
  content,
  property,
  variant,
}: {
  content: Extract<WorkspaceFieldContent, { type: "date" }>;
  property: GenericProperty;
  variant: FieldValueVariant;
}) => {
  const format = useFormatter();

  const value = content.value;
  const date =
    value !== null && /^\d{4}-\d{2}-\d{2}$/u.test(value)
      ? Result.try(() => Temporal.PlainDate.from(value)).unwrapOr(null)
      : null;
  if (date === null) {
    if (variant === "table") {
      return (
        <SelectFieldValue property={property} value={null} variant={variant} />
      );
    }
    return <EmptyFieldValue variant={variant} />;
  }

  const formatted = format.dateTime(
    date.toZonedDateTime({
      plainTime: Temporal.PlainTime.from("00:00"),
      timeZone: "UTC",
    }).epochMilliseconds,
    {
      year: "numeric",
      month: "short",
      day: "numeric",
      timeZone: "UTC",
    },
  );

  if (variant === "kanban") {
    return (
      <span className="text-muted-foreground bg-muted/60 rounded-sm px-1.5 py-0.5 text-xs leading-none">
        {formatted}
      </span>
    );
  }

  return (
    <span className={variant === "default" ? "text-sm" : undefined}>
      {formatted}
    </span>
  );
};

const SelectFieldValue = ({
  property,
  value,
  variant,
}: {
  property: GenericProperty;
  value: string | null;
  variant: FieldValueVariant;
}) => {
  const t = useTranslations();
  const color = getSelectPropertyColor(property, value);

  if (variant === "kanban") {
    return (
      <TruncatedText
        className="rounded-sm px-1.5 py-0.5 text-xs leading-none font-medium"
        render={<BidiText as="span" />}
        style={{
          backgroundColor: color?.background,
          color: color?.foreground,
        }}
      >
        {value ?? t("common.empty")}
      </TruncatedText>
    );
  }

  return (
    <span
      className={
        variant === "table"
          ? "flex max-w-full items-center gap-x-1 rounded-sm px-1 py-0.25 font-medium"
          : "flex w-max max-w-full items-center gap-x-1 rounded-sm px-1 py-0.25 text-sm font-medium"
      }
      style={{
        backgroundColor: color?.background,
        color: color?.foreground,
      }}
    >
      {variant === "table" && !value && <SquareMinusIcon className="size-4" />}
      <TruncatedText render={<BidiText as="span" />}>
        {value ?? t("common.empty")}
      </TruncatedText>
    </span>
  );
};

const MultiSelectFieldValue = ({
  property,
  value,
  variant,
}: {
  property: GenericProperty;
  value: string[];
  variant: FieldValueVariant;
}) => {
  if (value.length === 0) {
    if (variant === "table") {
      return (
        <SelectFieldValue property={property} value={null} variant={variant} />
      );
    }
    return <EmptyFieldValue variant={variant} />;
  }

  return (
    <span
      className={
        variant === "table"
          ? "flex min-w-0 flex-wrap gap-1.5"
          : "flex flex-wrap gap-1"
      }
    >
      {value.map((option) => (
        <SelectFieldValue
          key={option}
          property={property}
          value={option}
          variant={variant}
        />
      ))}
    </span>
  );
};

export const ClipFieldValue = ({
  content,
  variant,
}: {
  content: Extract<WorkspaceFieldContent, { type: "clip" }>;
  variant: FieldValueVariant;
}) => {
  const value = getClipFieldValueLabel({
    citation: content.citation,
    url: content.url,
  });

  if (variant === "kanban") {
    return (
      <TruncatedText
        className="text-muted-foreground bg-muted/60 rounded-sm px-1.5 py-0.5 text-xs leading-none"
        render={<BidiText as="span" />}
      >
        {value}
      </TruncatedText>
    );
  }

  return (
    <TruncatedText
      className="text-muted-foreground text-sm"
      render={<BidiText as="span" />}
    >
      {value}
    </TruncatedText>
  );
};

type PendingSkeletonProps = {
  contentType: PropertyContentType;
};

export const PendingSkeleton = ({ contentType }: PendingSkeletonProps) => {
  if (contentType === "single-select") {
    return <Skeleton className="h-4 w-16 rounded-full" />;
  }

  if (contentType === "multi-select") {
    return (
      <div className="flex flex-wrap gap-1">
        <Skeleton className="h-4 w-12 rounded-full" />
        <Skeleton className="h-4 w-16 rounded-full" />
      </div>
    );
  }

  if (contentType === "date") {
    return <Skeleton className="h-3.5 w-20" />;
  }

  if (contentType === "int") {
    return <Skeleton className="h-3.5 w-10" />;
  }

  if (contentType === "file") {
    return <Skeleton className="h-4 w-24" />;
  }

  return (
    <div className="flex w-full max-w-[12rem] flex-col gap-1">
      <Skeleton className="h-3 w-full" />
      <Skeleton className="h-3 w-3/4" />
    </div>
  );
};

export const getSelectPropertyColor = (
  property: GenericProperty,
  option: string | null,
) => {
  if (!option) {
    return emptyColor;
  }

  if (
    property.content.type !== "single-select" &&
    property.content.type !== "multi-select"
  ) {
    return undefined;
  }

  const color = property.content.options.find((o) => o.value === option)?.color;

  if (color === undefined) {
    return undefined;
  }

  return resolveOptionColor(color);
};

/**
 * A formatted int or money value: a small chip on a card, one line cut at
 * its container everywhere else.
 */
export const NumericFieldText = ({
  children,
  variant,
}: {
  children: string;
  variant: FieldValueVariant;
}) => {
  if (variant === "kanban") {
    return (
      <span className="text-muted-foreground bg-muted/60 rounded-sm px-1.5 py-0.5 text-xs leading-none tabular-nums">
        {children}
      </span>
    );
  }

  return (
    <TruncatedText
      className={cn(
        "tabular-nums",
        // Figures in a column are compared digit under digit.
        variant === "table" ? "block w-full text-end" : "text-start text-sm",
      )}
    >
      {children}
    </TruncatedText>
  );
};
