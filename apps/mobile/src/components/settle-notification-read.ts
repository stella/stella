import { Result } from "better-result";

import { useChanged } from "@/components/changes";
import type { AccessTokenSource } from "@/connection/session";
import { useSession } from "@/connection/session-provider";
import type { ApiError } from "@/state/api-request";

/**
 * Settles a write that marks notifications read, from the list or a tapped
 * push. Stored or not, the list is read again and shows what the server
 * holds: a read that did not arrive leaves its item unread.
 */
export const useSettleNotificationRead = () => {
  const { end } = useSession();
  const changed = useChanged();
  return async (
    source: AccessTokenSource,
    write: Promise<Result<unknown, ApiError>>,
  ): Promise<void> => {
    const written = await write;
    if (Result.isError(written) && written.error._tag === "SignedOutError") {
      end(source);
      return;
    }
    changed("notifications");
  };
};
