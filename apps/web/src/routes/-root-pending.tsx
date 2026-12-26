import { useRouter } from "@tanstack/react-router";
import type { RouteComponent } from "@tanstack/react-router";
import { IntlProvider } from "use-intl";

import { PageMain } from "@/components/page-main";
import { PendingTextIntlScope } from "@/components/pending-text";
import {
  DefaultPendingComponent,
  PENDING_STATUS_PROPS,
} from "@/components/route-components";
import {
  selectLoadedLang,
  selectRenderedMessages,
  useI18nStore,
} from "@/i18n/i18n-store";
import { intlErrorHandlers } from "@/i18n/intl-errors";
import { isPublicKnowledgeEnabled } from "@/lib/knowledge/public-knowledge-launch";
import { matchedAppFrameScope } from "@/routes/-app-frame-scope";
import { selectAppFrame } from "@/routes/-app-frame.logic";
import { AuthFrameNotePending } from "@/routes/-auth-frame-note";
import { AuthFrameShell } from "@/routes/-auth-frame.pending";
import { useHydrationSafeMatches } from "@/routes/-hydration-matches";
import { ProtectedPendingSkeleton } from "@/routes/-protected-pending-skeleton";
import {
  leafPendingView,
  leafRedirectFrameScope,
  PendingViewOf,
} from "@/routes/-route-pending-view";

// The request-local message snapshot is also restored before the browser
// hydrates, so wrapping labels have the same geometry on both first paints.
const LocalizedStandalonePending = ({ view }: { view: RouteComponent }) => {
  const locale = useI18nStore(selectLoadedLang);
  const messages = useI18nStore(selectRenderedMessages);
  return (
    <IntlProvider
      locale={locale}
      messages={messages}
      timeZone="UTC"
      {...intlErrorHandlers(locale)}
    >
      <PendingTextIntlScope formattingLocale={locale}>
        <PendingViewOf view={view} />
      </PendingTextIntlScope>
    </IntlProvider>
  );
};

/**
 * The root's pending view: what a cold load paints before the app mounts,
 * on the server for every page that does not render there. The matches are
 * resolved from the URL before any loader runs, so a page in the member frame
 * paints that frame here already, with the page's own pending view as its
 * body, and the frame host's skeleton that follows has the same shape.
 * Auth pages share their header and form column with the mounted auth frame.
 */
export function RootPendingComponent() {
  const router = useRouter();
  // Everything below follows one list of matches, so the frame and the page
  // in it never come from two different locations.
  const matches = useHydrationSafeMatches();
  const leaf = matches.at(-1)?.staticData;
  const frame = selectAppFrame({
    scope: matchedAppFrameScope(matches),
    routeIds: matches.map((match) => match.routeId),
    // No guard has run yet: a member page answers with the frame it
    // shows while the session is read.
    hasRouteUser: false,
    publicKnowledge: isPublicKnowledgeEnabled(),
    redirectScope: leafRedirectFrameScope(router.routesById, matches),
  });
  const pagePending = leafPendingView(router.routesById, matches);
  if (frame === "auth") {
    return (
      <div {...PENDING_STATUS_PROPS}>
        <AuthFrameShell
          note={leaf?.authFrameNote ? <AuthFrameNotePending /> : null}
        >
          {pagePending ? (
            <PendingViewOf view={pagePending} />
          ) : (
            <DefaultPendingComponent announce={false} />
          )}
        </AuthFrameShell>
      </div>
    );
  }
  if ((frame === "none" || frame === "shell") && pagePending) {
    const page =
      leaf?.pendingText === "request-locale" ? (
        <LocalizedStandalonePending view={pagePending} />
      ) : (
        <PendingViewOf view={pagePending} />
      );
    return (
      <div {...PENDING_STATUS_PROPS} className="flex h-dvh w-full flex-col">
        {frame === "shell" ? <PageMain>{page}</PageMain> : page}
      </div>
    );
  }
  if (frame !== "checking" && frame !== "neutral") {
    return (
      <PageMain>
        <DefaultPendingComponent className="h-dvh" />
      </PageMain>
    );
  }
  return (
    // The layout `RootApp` gives the frame host, and the one announced busy
    // region; the frame skeleton inside is decoration. No intl here: the
    // client hydrates this paint before it restores the account's locale, so
    // its labels are bars until the frame host's skeleton takes over.
    <div {...PENDING_STATUS_PROPS} className="flex h-dvh w-full flex-col">
      <ProtectedPendingSkeleton
        body={pagePending}
        inspectorOnEntry={leaf?.inspector}
      />
    </div>
  );
}
