import { panic } from "better-result";
import { sql } from "drizzle-orm";
import type { SQL } from "drizzle-orm";

import { member, session } from "@/api/db/auth-schema";
import type { MemberAuthentication } from "@/api/lib/auth/member-authorization";
import { liveSessionRowPredicate } from "@/api/lib/db/session-liveness";

/**
 * A condition of the member lookup: a member of a browser session is read
 * together with that session, one row by primary key. The lookup joins the
 * account, so only the session's own conditions are added. The other kinds
 * name no session of their own; the boundary that admits the credential
 * checks it.
 */
export const memberSessionCondition = (
  authentication: MemberAuthentication,
): SQL<boolean> | undefined => {
  switch (authentication.kind) {
    case "app_grant":
    case "credential":
      return undefined;
    case "browser_session":
      return sql<boolean>`exists (
        select 1 from ${session}
        where ${session.id} = ${authentication.sessionId}
          and ${session.userId} = ${member.userId}
          and ${liveSessionRowPredicate(new Date())}
      )`;
    default:
      authentication satisfies never;
      return panic("Unhandled member authentication");
  }
};
