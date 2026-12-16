import { createFileRoute } from "@tanstack/react-router";

import { pageTitle } from "@/lib/page-title";
import { APP_FRAME_SCOPE } from "@/routes/-app-frame-scope";

import { UnsubscribePage } from "./-unsubscribe.page";
import { UnsubscribePending } from "./-unsubscribe.pending";

/**
 * The page an email's unsubscribe link opens. The link's token rides in the
 * URL fragment, which the browser never sends to a server; the page posts it
 * to the API once the reader confirms.
 */
export const Route = createFileRoute("/unsubscribe")({
  ssr: false,
  staticData: {
    // The sign-in frame: stella's wordmark and the signed-out pages' layout.
    appFrame: APP_FRAME_SCOPE.auth,
    pendingText: "request-locale",
  },
  head: () => ({
    meta: [
      { title: pageTitle("notifications.title") },
      { name: "referrer", content: "no-referrer" },
      { name: "robots", content: "noindex,nofollow" },
    ],
  }),
  component: UnsubscribePage,
  pendingComponent: UnsubscribePending,
});
