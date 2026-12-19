import { createContext } from "react";

import type { AccessTokenSource } from "@/connection/session";
import type { UserFileLinks } from "@/state/user-file-image";

/**
 * The thread on screen and the session that reads it, for a coding agent's
 * step to read what it produced and a sent file to show and open: stella
 * stores both with the thread.
 */
export const ThreadSteps = createContext<
  | {
      readonly fresh: boolean;
      readonly source: AccessTokenSource;
      readonly threadId: string;
      /** The storage links of the thread's files, kept while they work. */
      readonly links: UserFileLinks;
    }
  | undefined
>(undefined);
