import { inArray } from "drizzle-orm";
import type { PgAsyncDatabase, PgQueryResultHKT } from "drizzle-orm/pg-core";

import { user } from "@/api/db/auth-schema";

/**
 * Names, emails and avatars for the people who wrote or did something in one
 * matter, on the reader's scoped connection. The row policy of `user`
 * (`auth_user_select`) decides whom that connection reads: the reader, members
 * of the organization, and people with a deleted account who are assigned to a
 * task, or created or edited an entity, in a matter the reader opens. Anyone
 * else is left out of the answer. The policy scopes the read, so this module is
 * listed in the user-query lint rule's `allowedFiles`. Pass only ids read from
 * rows already scoped to the authorized matter.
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
