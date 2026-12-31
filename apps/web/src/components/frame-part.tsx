import { useState } from "react";
import type { FunctionComponent, ReactNode } from "react";

import { useTranslations } from "use-intl";

import { Button } from "@stll/ui/button";
import { cn } from "@stll/ui/utils";

import { LazyPart } from "@/components/lazy-part";
import {
  RecoverableErrorStatus,
  reloadAdvice,
} from "@/components/recoverable-error-status";
import type { TranslationKey } from "@/i18n/types";
import { reloadDocument } from "@/lib/account/document-load";

type FailureLayout = {
  partLabel?: TranslationKey | undefined;
  surface?: "bar" | "dialog";
  wrap?: (notice: ReactNode) => ReactNode;
  action?: (label: string, run: () => void) => ReactNode;
};

const PartFailure = ({
  retry,
  layout,
}: {
  retry: (() => void) | null;
  layout: FailureLayout | undefined;
}): ReactNode => {
  const t = useTranslations();
  const label = retry ? t("common.retry") : t("common.reload");
  const run = retry ?? (() => reloadDocument());
  const notice = (
    <RecoverableErrorStatus
      className={cn(
        "flex w-full items-start gap-2 py-2 text-sm sm:py-2.5",
        layout?.surface === "dialog" ? "px-0" : "px-3",
      )}
      icon={
        layout?.surface === "bar" && (
          <span
            aria-hidden="true"
            className="bg-warning mt-3 size-1.5 shrink-0 rounded-full sm:mt-2.5"
          />
        )
      }
      messageClassName="min-w-0 flex-1 pt-1.5 leading-5 sm:pt-1"
      message={
        <>
          {layout?.partLabel
            ? t("workspaces.partLoadNamed", { name: t(layout.partLabel) })
            : t("common.partLoadFailed")}
          {!retry && ` ${reloadAdvice(t)}`}
        </>
      }
      actions={
        layout?.action ? (
          layout.action(label, run)
        ) : (
          <Button size="sm" variant="outline" onClick={run}>
            {label}
          </Button>
        )
      }
    />
  );
  return layout?.wrap ? layout.wrap(notice) : notice;
};

// A browser can remember a failed dependency even for a fresh lazy type.
// Offer one retry, then let the person choose when to reload the page.
type PartLoad<P extends object> = () => Promise<{
  default: FunctionComponent<P>;
}>;
type Place = "quiet" | "inline" | FailureLayout;

export const FramePart = <P extends object>({
  load,
  props,
  place,
  onReady,
  pending,
}: {
  load: PartLoad<P>;
  props: P;
  place: Place;
  onReady?: (() => void) | undefined;
  pending?: ReactNode;
}) => {
  const [retried, setRetried] = useState(false);
  return (
    <LazyPart
      onReady={onReady}
      load={load}
      props={props}
      pending={pending}
      failure={(retry) => {
        if (place === "quiet") {
          return null;
        }
        return (
          <PartFailure
            layout={typeof place === "object" ? place : undefined}
            retry={
              retried
                ? null
                : () => {
                    setRetried(true);
                    retry();
                  }
            }
          />
        );
      }}
    />
  );
};
export const framePart = <P extends object>(
  load: PartLoad<P>,
  place: Place,
  pending?: (props: P) => ReactNode,
) => {
  const Part = (props: P) => (
    <FramePart
      load={load}
      place={place}
      props={props}
      pending={pending?.(props)}
    />
  );
  return Part;
};
