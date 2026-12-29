import { useQuery } from "@tanstack/react-query";
import { useTranslations } from "use-intl";

import { BidiText } from "@stll/ui/bidi-text";
import { useDebouncedValue } from "@stll/ui/effects";

import { userErrorFromThrown } from "@/lib/errors/user-safe";
import {
  numberSeriesDraftPreviewOptions,
  numberSeriesPreviewOptions,
} from "@/lib/organization/number-series";
import type {
  NumberSeriesDraft,
  NumberSeriesDraftPreviewData,
  NumberSeriesPreviewData,
} from "@/lib/organization/number-series";
import { useOrganizationToday } from "@/lib/organization/organization-today";

const DRAFT_PREVIEW_DELAY_MS = 300;

export const NumberSeriesPreviewValue = ({
  preview,
}: {
  preview: Pick<
    NumberSeriesPreviewData,
    "number" | "availability" | "variesBySeller"
  >;
}) => {
  const t = useTranslations();
  return (
    <div className="flex flex-col gap-1">
      <output className="font-mono tabular-nums">
        <BidiText>{preview.number}</BidiText>
      </output>
      {preview.availability === "already_allocated" && (
        <p role="status" className="text-destructive text-sm">
          {t("billing.numberSeries.previewAllocated")}
        </p>
      )}
      {preview.variesBySeller && (
        <p className="text-muted-foreground text-sm">
          {t("billing.numberSeries.nextVaries")}
        </p>
      )}
    </div>
  );
};

export const NumberSeriesPreview = (options: {
  organizationId: string;
  id: string;
  date: string;
}) => {
  const t = useTranslations();
  const query = useQuery(numberSeriesPreviewOptions(options));
  return (
    <div className="flex flex-col gap-1">
      {query.isPending && (
        <p className="text-muted-foreground text-sm">{t("common.loading")}</p>
      )}
      {query.error !== null && <NumberSeriesRefusal error={query.error} />}
      {query.data !== undefined && (
        <NumberSeriesPreviewValue preview={query.data} />
      )}
    </div>
  );
};

type NumberSeriesDraftPreviewProps = {
  organizationId: string;
  /** Null while the form does not describe a number yet. */
  draft: NumberSeriesDraft | null;
};

/** What saving the form makes the next number, before it is saved. */
export const NumberSeriesDraftPreview = ({
  organizationId,
  draft,
}: NumberSeriesDraftPreviewProps) => {
  const t = useTranslations();
  // Compared as text, so typing a name asks for nothing.
  const settled = useDebouncedValue(
    JSON.stringify(draft),
    DRAFT_PREVIEW_DELAY_MS,
  );
  return (
    <div className="flex min-h-12 flex-col gap-1" aria-live="polite">
      <p className="text-sm font-medium">{t("billing.numberSeries.preview")}</p>
      {draft !== null && settled === JSON.stringify(draft) && (
        <SettledDraftPreview organizationId={organizationId} draft={draft} />
      )}
    </div>
  );
};

const SettledDraftPreview = ({
  organizationId,
  draft,
}: {
  organizationId: string;
  draft: NumberSeriesDraft;
}) => {
  const t = useTranslations();
  // At the organization's midnight an open form asks again: the number may
  // start on a new month or year.
  const day = useOrganizationToday();
  const query = useQuery({
    ...numberSeriesDraftPreviewOptions({
      organizationId,
      draft,
      today: day.type === "items" ? day.items : null,
    }),
    // Asked once, for the day; without one only when it cannot be read.
    enabled: day.type !== "pending",
  });
  if (query.error !== null) {
    return <NumberSeriesRefusal error={query.error} />;
  }
  if (query.data === undefined) {
    return (
      <p className="text-muted-foreground text-sm">{t("common.loading")}</p>
    );
  }
  return <NumberSeriesDraftPreviewValue preview={query.data} />;
};

export const NumberSeriesDraftPreviewValue = ({
  preview,
}: {
  preview: NumberSeriesDraftPreviewData;
}) => {
  const t = useTranslations();
  const { skipped } = preview;
  return (
    <>
      <NumberSeriesPreviewValue preview={preview} />
      {skipped !== null && (
        <p className="text-muted-foreground text-sm">
          {skipped.first === skipped.last
            ? t("billing.numberSeries.nextSkippedOne", {
                number: skipped.first,
              })
            : t("billing.numberSeries.nextSkippedRange", {
                first: skipped.first,
                last: skipped.last,
              })}
        </p>
      )}
    </>
  );
};

export const NumberSeriesRefusal = ({ error }: { error: unknown }) => {
  const t = useTranslations();
  return (
    <p role="alert" className="text-destructive text-sm">
      {userErrorFromThrown(error, t("errors.actionFailed"))}
    </p>
  );
};
