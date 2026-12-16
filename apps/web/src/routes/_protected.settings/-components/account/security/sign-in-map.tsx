import { useQuery } from "@tanstack/react-query";

import { useObjectUrl } from "@stll/ui/effects-dom";
import { cn } from "@stll/ui/utils";

import { sessionSignInMapOptions } from "@/lib/account/session-sign-ins";
import { useAuthenticatedUser } from "@/lib/authenticated-user-context";
import { queryView } from "@/lib/query-view.logic";
import { useQueryViewError } from "@/lib/use-query-view";

type SignInMapProps = {
  sessionId: string;
  alt: string;
  /** The image's box; the placeholder keeps it while the map loads. */
  className: string;
};

/**
 * The map of where a session signed in. It is read only while shown (a
 * popover that is open, a review card); a closed popover stops observing the
 * read, so the cache lets it go like any unused query. A failed read leaves
 * the placeholder: the place's name beside the map still says where.
 */
export const useSignInMap = (sessionId: string, enabled: boolean) => {
  const { id: userId } = useAuthenticatedUser();
  const view = queryView(
    useQuery({
      ...sessionSignInMapOptions({ userId, sessionId }),
      enabled,
      subscribed: enabled,
    }),
  );
  useQueryViewError(view, "SignInMap:read");
  return useObjectUrl(
    enabled && view.type === "items" ? view.items : undefined,
  );
};
export const SignInMap = ({ sessionId, alt, className }: SignInMapProps) => {
  const src = useSignInMap(sessionId, true);
  return src === undefined ? (
    <div aria-hidden="true" className={cn("bg-muted", className)} />
  ) : (
    <img alt={alt} className={className} decoding="async" src={src} />
  );
};
