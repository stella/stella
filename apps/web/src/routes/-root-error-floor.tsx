import { createContext, use, useState } from "react";
import type { ReactNode } from "react";

import { CatchBoundary } from "@tanstack/react-router";
import { Result } from "better-result";

import { Button } from "@stll/ui/button";

import { MessagePageFace } from "@/components/message-page-face.pending";
import { PageMain } from "@/components/page-main";
import { getCoreTranslator } from "@/i18n/translator";
import { reloadDocument } from "@/lib/account/document-load";
import { getAnalytics } from "@/lib/analytics/provider";
import {
  leaveErrorToBoundary,
  reportErrorOnce,
} from "@/lib/analytics/reported-error";

/** Sends an error once. A report that fails must not take the page along. */
const reportRootError = (error: unknown): void => {
  reportErrorOnce(error, (caughtError) => {
    Result.try(() => {
      getAnalytics().captureError(caughtError, {
        fingerprintKey: "RootErrorFloor:failure",
        scope: { type: "handler", handlerId: "root-error-floor.failure" },
      });
    }).unwrapOr(undefined);
  });
};

/** Uses no provider and reads no context, so none can take it away. */
const BarePage = () => {
  const t = getCoreTranslator();
  return (
    <div className="flex h-dvh w-full flex-col">
      <PageMain>
        <MessagePageFace
          actions={
            <Button onClick={() => reloadDocument()}>
              {t("common.reload")}
            </Button>
          }
          description={t("common.partReload")}
          role="alert"
          title={t("routeError.title")}
        />
      </PageMain>
    </div>
  );
};

const HoldBarePageContext = createContext<() => void>(() => undefined);

/**
 * Keeps the bare page once it was needed. The router clears its own error
 * boundary with every step, also with one the failed page started itself; that
 * would draw the failed page again. Stands above that boundary, in the shell.
 */
export const RootErrorFloorHost = ({ children }: { children: ReactNode }) => {
  const [stands, setStands] = useState(false);
  if (stands) {
    return <BarePage />;
  }
  return (
    <HoldBarePageContext value={() => setStands(true)}>
      {children}
    </HoldBarePageContext>
  );
};

type RootErrorFloorProps = {
  /** The app's own error page, with all its providers. */
  children: ReactNode;
  /** What that page is there for; it reports it only once it stands. */
  error: unknown;
};

/**
 * What stands when the root's error page fails as well. That page mounts the
 * providers that may just have failed; without a floor it would fail the same
 * way again and again. Only the person starts another try, with a reload.
 */
export const RootErrorFloor = ({ children, error }: RootErrorFloorProps) => {
  const holdBarePage = use(HoldBarePageContext);
  return (
    <CatchBoundary
      errorComponent={BarePage}
      getResetKey={() => 0}
      onCatch={(secondError) => {
        holdBarePage();
        leaveErrorToBoundary(secondError);
        reportRootError(error);
        reportRootError(secondError);
      }}
    >
      {children}
    </CatchBoundary>
  );
};
