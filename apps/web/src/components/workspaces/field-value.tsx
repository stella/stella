import { useTranslations } from "use-intl";

import { formatMoneyCents } from "@stll/money";
import { parsePlainDate, Temporal } from "@stll/time";
import { BidiText } from "@stll/ui/bidi-text";
import { SquareMinusIcon } from "@stll/ui/icons";
import { Loader } from "@stll/ui/loader";
import { TruncatedText } from "@stll/ui/truncated-text";
import { cn } from "@stll/ui/utils";
import {
  ClipFieldValue,
  EmptyFieldValue,
  ErrorFieldValue,
  formatIntFieldValue,
  getSelectPropertyColor,
  NumericFieldText,
  PendingSkeleton,
  PersonAvatar,
  RecordFieldValue,
  UnsupportedFieldValue,
} from "@stll/workspace-ui/field-value";
import type { FieldValueVariant } from "@stll/workspace-ui/field-value";

import { HighlightedText } from "@/components/workspaces/table/find-highlight";
import { useFormatter, useFormattingLocale } from "@/i18n/formatting-context";
import type { WorkspaceFieldContent, WorkspaceProperty } from "@/lib/types";

export type { FieldValueVariant } from "@stll/workspace-ui/field-value";

type FieldValueProps = {
  content: WorkspaceFieldContent | undefined;
  property: WorkspaceProperty;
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
    return (
      <FileFieldValue
        content={content}
        propertyId={property.id}
        variant={resolvedVariant}
      />
    );
  }

  if (content.type === "text") {
    return (
      <TextFieldValue
        content={content}
        propertyId={property.id}
        variant={resolvedVariant}
      />
    );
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
    return (
      <PersonFieldValue
        content={content}
        propertyId={property.id}
        variant={resolvedVariant}
      />
    );
  }

  if (content.type === "single-select") {
    return (
      <SelectFieldValue
        property={property}
        propertyId={property.id}
        value={content.value}
        variant={resolvedVariant}
      />
    );
  }

  if (content.type === "multi-select") {
    return (
      <MultiSelectFieldValue
        property={property}
        propertyId={property.id}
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

const MoneyFieldValue = ({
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

const PersonFieldValue = ({
  content,
  propertyId,
  variant,
}: {
  content: Extract<WorkspaceFieldContent, { type: "person" }>;
  propertyId?: string | undefined;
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
      <TruncatedText>
        <HighlightedText columnId={propertyId} text={content.name} />
      </TruncatedText>
    </span>
  );
};

const PendingFieldValue = ({
  contentType,
  preview,
  variant,
}: {
  contentType: WorkspaceProperty["content"]["type"];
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
      <>
        <Loader
          className="absolute end-1 top-1 z-20 size-3 shrink-0"
          label={t("common.loading")}
          size="sm"
        />
        {hasPreview ? (
          <TruncatedText lines={2} render={<BidiText as="div" />}>
            {trimmedPreview}
          </TruncatedText>
        ) : (
          <PendingSkeleton contentType={contentType} />
        )}
      </>
    );
  }

  return (
    <span
      aria-busy="true"
      className="text-muted-foreground flex items-center gap-1.5 text-sm"
      role="status"
    >
      {t("workspaces.fields.calculating")}
      <Loader className="size-2" size="sm" variant="decorative" />
    </span>
  );
};

const FileFieldValue = ({
  content,
  propertyId,
  variant,
}: {
  content: Extract<WorkspaceFieldContent, { type: "file" }>;
  propertyId: string;
  variant: FieldValueVariant;
}) => {
  if (variant === "kanban") {
    return null;
  }

  return (
    <TruncatedText
      className={cn(variant !== "table" && "text-sm")}
      lines={variant === "table" ? 1 : "none"}
      render={<BidiText as="span" />}
      tooltip={content.fileName}
    >
      <HighlightedText columnId={propertyId} text={content.fileName} />
    </TruncatedText>
  );
};

const TextFieldValue = ({
  content,
  propertyId,
  variant,
}: {
  content: Extract<WorkspaceFieldContent, { type: "text" }>;
  propertyId: string;
  variant: FieldValueVariant;
}) => {
  const value = <HighlightedText columnId={propertyId} text={content.value} />;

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
        {value}
      </TruncatedText>
    );
  }

  return (
    <TruncatedText
      className={cn(variant !== "table" && "text-sm")}
      // A table row holds one line: a second clamped line has no room there,
      // and the first would be cut in the middle of a word without an ellipsis.
      lines={variant === "table" ? 1 : 2}
      render={<BidiText as="span" />}
    >
      {value}
    </TruncatedText>
  );
};

const DateFieldValue = ({
  content,
  property,
  variant,
}: {
  content: Extract<WorkspaceFieldContent, { type: "date" }>;
  property: WorkspaceProperty;
  variant: FieldValueVariant;
}) => {
  const format = useFormatter();

  const date = content.value ? parsePlainDate(content.value) : null;
  if (date === null) {
    if (variant === "table") {
      return (
        <SelectFieldValue
          property={property}
          propertyId={property.id}
          value={null}
          variant={variant}
        />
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
    <span className={cn(variant === "default" ? "text-sm" : undefined)}>
      {formatted}
    </span>
  );
};

const SelectFieldValue = ({
  property,
  propertyId,
  value,
  variant,
}: {
  property: WorkspaceProperty;
  propertyId: string;
  value: string | null;
  variant: FieldValueVariant;
}) => {
  const t = useTranslations();
  const color = getSelectPropertyColor(property, value);
  // Only the stored option is marked: the "empty" placeholder is the app's own
  // word, not a value a find could have matched.
  const label =
    value === null ? (
      t("common.empty")
    ) : (
      <HighlightedText columnId={propertyId} text={value} />
    );

  if (variant === "kanban") {
    return (
      <TruncatedText
        className="rounded-sm px-1.5 py-0.5 text-xs leading-none font-medium"
        style={{
          backgroundColor: color?.background,
          color: color?.foreground,
        }}
        render={<BidiText as="span" />}
      >
        {label}
      </TruncatedText>
    );
  }

  return (
    <span
      className={cn(
        variant === "table"
          ? "flex w-fit max-w-full items-center gap-x-1 rounded-sm px-1.5 py-0.25"
          : "flex w-max max-w-full items-center gap-x-1 rounded-sm px-1 py-0.25 text-sm font-medium",
      )}
      style={{
        backgroundColor: color?.background,
        color: color?.foreground,
      }}
    >
      {variant === "table" && !value && <SquareMinusIcon className="size-4" />}
      <TruncatedText render={<BidiText as="span" />}>{label}</TruncatedText>
    </span>
  );
};

const MultiSelectFieldValue = ({
  property,
  propertyId,
  value,
  variant,
}: {
  property: WorkspaceProperty;
  propertyId: string;
  value: string[];
  variant: FieldValueVariant;
}) => {
  if (value.length === 0) {
    if (variant === "table") {
      return (
        <SelectFieldValue
          property={property}
          propertyId={propertyId}
          value={null}
          variant={variant}
        />
      );
    }
    return <EmptyFieldValue variant={variant} />;
  }

  return (
    <span
      className={cn(
        variant === "table"
          ? "flex min-w-0 flex-wrap gap-1.5"
          : "flex flex-wrap gap-1",
      )}
    >
      {value.map((option) => (
        <SelectFieldValue
          key={option}
          property={property}
          propertyId={propertyId}
          value={option}
          variant={variant}
        />
      ))}
    </span>
  );
};
