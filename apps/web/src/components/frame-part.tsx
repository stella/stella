import { useState } from "react";
import type { FunctionComponent, ReactNode } from "react";

import { useTranslations } from "use-intl";

import { Button } from "@stll/ui/button";
import { cn } from "@stll/ui/utils";

import { LazyPart } from "@/components/lazy-part";
import { RecoverableErrorStatus } from "@/components/recoverable-error-status";
import { hasUnsavedWork } from "@/hooks/unsaved-work-registry";
import { reloadDocument } from "@/lib/account/document-load";

const PartFailure = ({
  retry,
  name,
}: {
  retry: (() => void) | null;
  name?: string | undefined;
}) => {
  const t = useTranslations("common");
  return (
    <RecoverableErrorStatus
      className={cn(
        "flex gap-3 p-3 text-sm",
        name
          ? "bg-background fixed inset-x-4 bottom-4 z-50 mx-auto max-w-md items-end rounded-lg border shadow-md"
          : "w-full items-start",
      )}
      messageClassName="min-w-0 flex-1"
      message={
        <>
          {name ? t("partLoadNamed", { name }) : t("partLoadFailed")}
          {!retry && (
            <> {hasUnsavedWork() ? t("partSaveReload") : t("partReload")}</>
          )}
        </>
      }
      actions={
        <Button size="sm" variant="outline" onClick={retry ?? reloadDocument}>
          {retry ? t("retry") : t("reload")}
        </Button>
      }
    />
  );
};

// A browser can remember a failed dependency even for a fresh lazy type.
// Offer one retry, then let the person choose when to reload the page.
type PartLoad<P extends object> = () => Promise<{
  default: FunctionComponent<P>;
}>;
type Place<P> = "quiet" | "inline" | ((props: P) => string | null);

export const FramePart = <P extends object>({
  load,
  props,
  place,
  pending,
}: {
  load: PartLoad<P>;
  props: P;
  place: Place<P>;
  pending?: ReactNode;
}) => {
  const [retried, setRetried] = useState(false);
  return (
    <LazyPart
      load={load}
      props={props}
      pending={pending}
      failure={(retry) => {
        const name = typeof place === "function" ? place(props) : undefined;
        if (place === "quiet" || name === null) {
          return null;
        }
        return (
          <PartFailure
            name={name}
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
  place: Place<P>,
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
