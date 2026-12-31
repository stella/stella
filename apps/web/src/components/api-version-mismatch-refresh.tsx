import { createContext, use, useRef, useState } from "react";
import type { PropsWithChildren } from "react";

import { queryOptions } from "@tanstack/react-query";
import { useRouterState } from "@tanstack/react-router";
import { panic } from "better-result";
import * as v from "valibot";

import { fetchWithTimeout } from "@stll/fetch";
import { useExternalSyncEffect, useMountEffect } from "@stll/ui/effects";

import { env } from "@/env";
import { useChromeQuery } from "@/hooks/use-chrome-query";
import { browserApiRootUrl } from "@/lib/api-url";
import { shouldHoldReload } from "@/lib/preload-error-recovery";
import { queryView } from "@/lib/query-view.logic";
import { compareSemver } from "@/lib/semver-compare";
import { resourceQueryOptions } from "@/lib/workspaces/resource-query-options";

import {
  shouldRefreshAfterNavigation,
  shouldRefreshWhenHidden,
} from "./api-version-mismatch-refresh.logic";

export const ApiVersionMismatchProvider = ({ children }: PropsWithChildren) => {
  const pathname = useRouterState({
    select: (state) => state.location.pathname,
  });
  const [serverVersion, setServerVersion] = useState<string | null>(null);

  return (
    <ApiVersionMismatchReporterContext value={setServerVersion}>
      {serverVersion ? (
        <VersionRefreshObserver key={serverVersion} pathname={pathname} />
      ) : null}
      {children}
    </ApiVersionMismatchReporterContext>
  );
};

export const ApiVersionMismatchReporter = () => {
  const serverVersion = useAvailableServerVersion();
  const reportServerVersion = useVersionMismatchReporter();

  // Keep the mismatch in the root provider after this protected-route reporter
  // unmounts, so the persistent observer can refresh at the new pathname.
  useExternalSyncEffect(() => {
    reportServerVersion(serverVersion);
  }, [reportServerVersion, serverVersion]);

  return null;
};

const FIVE_MIN_MS = 5 * 60 * 1000;
const ApiVersionMismatchReporterContext = createContext<
  ((serverVersion: string | null) => void) | undefined
>(undefined);

const healthSchema = v.object({
  status: v.literal("ok"),
  version: v.pipe(v.string(), v.nonEmpty()),
});

const useAvailableServerVersion = (): string | null => {
  // Selfhost has its own GitHub-release-driven update banner.
  const enabled = !env.VITE_SELFHOST;
  const installedVersion = __APP_VERSION__;
  const versionQuery = useChromeQuery(
    resourceQueryOptions(
      queryOptions({
        queryKey: ["api-version-check"],
        enabled,
        staleTime: FIVE_MIN_MS,
        refetchInterval: FIVE_MIN_MS,
        refetchIntervalInBackground: false,
        retry: false,
        queryFn: async ({ signal }): Promise<string | null> => {
          const response = await fetchWithTimeout(
            browserApiRootUrl("/health"),
            {
              cache: "no-store",
              signal,
              timeoutMs: 8000,
            },
          );
          if (!response.ok) {
            return null;
          }
          const json: unknown = await response.json();
          const parsed = v.safeParse(healthSchema, json);
          return parsed.success ? parsed.output.version : null;
        },
      }),
      { type: "independent" },
    ),
  );

  const versionView = queryView(versionQuery);
  // The health-version hint only schedules an opportunistic refresh; failures leave the app usable.
  const serverVersion = versionView.type === "items" ? versionView.items : null;
  if (!enabled || !serverVersion) {
    return null;
  }

  return compareSemver(serverVersion, installedVersion) > 0
    ? serverVersion
    : null;
};

type VersionRefreshObserverProps = {
  pathname: string;
};

const VersionRefreshObserver = ({ pathname }: VersionRefreshObserverProps) => {
  const previousPathname = useRef(pathname);

  // A completed SPA navigation is a safe update boundary: route blockers have
  // already saved, discarded, or refused route-owned work before this changes.
  useExternalSyncEffect(() => {
    const from = previousPathname.current;
    previousPathname.current = pathname;
    if (
      shouldRefreshAfterNavigation({
        currentPathname: pathname,
        previousPathname: from,
        isReloadHeld: shouldHoldReload(),
      })
    ) {
      window.location.reload();
    }
  }, [pathname]);

  // A hidden tab is the other: the user cannot see the reload happen.
  useMountEffect(() => {
    const refreshIfHidden = () => {
      if (
        shouldRefreshWhenHidden({
          visibilityState: document.visibilityState,
          isReloadHeld: shouldHoldReload(),
        })
      ) {
        window.location.reload();
      }
    };
    refreshIfHidden();
    const controller = new AbortController();
    document.addEventListener("visibilitychange", refreshIfHidden, {
      signal: controller.signal,
    });
    return () => controller.abort();
  });

  return null;
};

const useVersionMismatchReporter = () => {
  const reportServerVersion = use(ApiVersionMismatchReporterContext);
  if (reportServerVersion === undefined) {
    return panic(
      "ApiVersionMismatchReporter must be used within ApiVersionMismatchProvider",
    );
  }
  return reportServerVersion;
};
