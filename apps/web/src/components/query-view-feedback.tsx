import { type MouseEvent, useId } from "react";

import { panic } from "better-result";
import { useTranslations } from "use-intl";

import { Button } from "@stll/ui/button";
import { RefreshCwIcon } from "@stll/ui/icons";
import { Loader } from "@stll/ui/loader";
import { cn } from "@stll/ui/utils";

import { detached } from "@/lib/detached";
import type { QueryView } from "@/lib/query-view.logic";

export type QueryViewFeedbackProps<TData, TError> = {
  view: QueryView<TData, TError>;
  /** Names what failed ("Templates didn't load."), where the region holds
   *  more than one read; the generic line otherwise. */
  message?: string | undefined;
  retryLabel?: string | undefined;
  /** "outline" where the retry is the only way on. */
  retryVariant?: "ghost" | "outline" | undefined;
  /** Retries the step that failed when it is not the read itself (a next
   *  page); the read's own refetch otherwise. */
  onRetry?: (() => Promise<unknown>) | undefined;
  /** "line" states the outcome in words, in the content's place. "compact"
   *  stands beside content that stays: one icon, the spinner or the failed
   *  read's retry, which names the failure in its tooltip. A phone's bar has
   *  no room for words beside a title and its open editor. */
  layout?: "line" | "menu" | "compact" | undefined;
};

/** An editor in the content beside the retry commits on blur, so a press on it
 *  leaves the focus there. */
const keepFocus = (event: MouseEvent) => {
  event.preventDefault();
};

export const QueryViewFeedback = <TData, TError>({
  layout = "line",
  message,
  onRetry,
  retryLabel,
  retryVariant = "ghost",
  view,
}: QueryViewFeedbackProps<TData, TError>) => {
  const t = useTranslations();
  const failureId = useId();
  switch (view.type) {
    case "pending":
      if (layout === "compact") {
        return <Loader label={t("common.loading")} size="sm" />;
      }
      return (
        <div
          role="status"
          className="text-muted-foreground flex items-center gap-2 text-sm"
        >
          <Loader size="sm" variant="decorative" />
          {t("common.loading")}
        </div>
      );
    case "empty":
      return null;
    case "items":
      if (view.refetchError === undefined) {
        return null;
      }
      break;
    case "error":
      break;
    default:
      view satisfies never;
      return panic("Unhandled query feedback state");
  }
  const failure = message ?? t("common.somethingWentWrong");
  const retry = () =>
    detached((onRetry ?? view.retry)(), "query-view-feedback.retry");
  if (layout === "compact") {
    return (
      <div role="alert" className="flex shrink-0 items-center">
        <span id={failureId} className="sr-only">
          {failure}
        </span>
        <Button
          aria-describedby={failureId}
          aria-label={t("common.retry")}
          onClick={retry}
          onMouseDown={keepFocus}
          size="icon-xs"
          tooltip={failure}
          variant="ghost"
        >
          <RefreshCwIcon aria-hidden="true" className="text-destructive" />
        </Button>
      </div>
    );
  }
  return (
    // Wraps and shrinks, whatever the container sets: a narrow or
    // single-line column (the sidebar) holds this too, and a row that cannot
    // shrink widens or overflows whatever contains it.
    <div
      role="alert"
      className={cn(
        "flex min-w-0 items-center gap-x-2 gap-y-1 whitespace-normal",
        layout === "menu"
          ? "min-h-8 justify-between ps-2 sm:min-h-7 pointer-coarse:min-h-11"
          : "flex-wrap",
      )}
    >
      <span id={failureId} className="text-destructive min-w-0 text-sm">
        {failure}
      </span>
      <Button
        aria-describedby={failureId}
        onClick={retry}
        onMouseDown={keepFocus}
        size="xs"
        variant={retryVariant}
      >
        {retryLabel ?? t("common.retry")}
      </Button>
    </div>
  );
};

/**
 * Says that something loads without drawing a line, beside a placeholder that
 * already holds the place: a line would push what stands below it.
 */
export const LoadingAnnouncement = () => {
  const t = useTranslations();
  return (
    <p className="sr-only" role="status">
      {t("common.loading")}
    </p>
  );
};

/**
 * A read's feedback once it has settled: nothing while it is on its way,
 * where the region's own pending view (placeholder rows, a page's pending
 * phase) already stands in for what it fills, then a failure as
 * `QueryViewFeedback` shows it.
 */
export const SettledQueryViewFeedback = <TData, TError>(
  props: QueryViewFeedbackProps<TData, TError>,
) => (props.view.type === "pending" ? null : <QueryViewFeedback {...props} />);
