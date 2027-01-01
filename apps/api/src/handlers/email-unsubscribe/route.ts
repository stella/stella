import unsubscribeFromEmail from "@/api/handlers/email-unsubscribe/unsubscribe";
import { routes } from "@/api/http/route";
import { createStandardApiBudget } from "@/api/lib/rate-limit/standard-api";

/**
 * An email's unsubscribe link carries a signed token instead of a session, so
 * it lives with the other public token routes, behind the shared API limiter.
 * The token rides in the path: a mail client's one-click button posts to the
 * address in the email's header as it is.
 */
export const emailUnsubscribeRoute = routes(
  {
    "/email-unsubscribe/:token": { POST: unsubscribeFromEmail },
  },
  {
    prefix: "/public",
    middleware: [createStandardApiBudget()],
  },
);
