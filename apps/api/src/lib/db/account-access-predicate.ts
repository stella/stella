import { sql } from "drizzle-orm";
import type { AnyColumn } from "drizzle-orm";

import { user } from "@/api/db/auth-schema";

/** Only a visible acting account may back a session or member action. */
export const accountAllowsAccess = ({ userId }: { userId: AnyColumn }) =>
  sql<boolean>`exists (select 1 from ${user}
    where ${user.id} = ${userId} and ${user.accessPauseId} is null)`;
