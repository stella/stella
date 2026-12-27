import { inArray } from "drizzle-orm";
import type { PgAsyncDatabase, PgQueryResultHKT } from "drizzle-orm/pg-core";

import { user } from "@/api/db/auth-schema";

/**
 * Names, emails and avatars for the people who wrote or did something in one
 * matter. A person keeps their name on it after their membership ends, and a
 * membership join would erase that, so this module is listed in the
 * user-query lint rule's `allowedFiles`. Pass only ids read from rows already
 * scoped to the authorized matter.
 */
export const readAuthorIdentities = async (
  tx: Pick<PgAsyncDatabase<PgQueryResultHKT>, "selectDistinct">,
  authorIds: readonly string[],
) =>
  authorIds.length === 0
    ? []
    : await tx
        .selectDistinct({
          deletedAt: user.deletedAt,
          email: user.email,
          id: user.id,
          image: user.image,
          name: user.name,
        })
        .from(user)
        .where(inArray(user.id, [...authorIds]));
