import { expect, test } from "bun:test";

import { createMockDatabase } from "@/api/db/sql-client";
import { transactionDouble } from "@/api/tests/helpers/test-transaction";

import { buildChatThumbnailQuery } from "../../scripts/backfill-image-thumbnails.helpers";

test.each([true, false])(
  "a chat file's organization comes from its thread, asked for or not (%s)",
  (includeOrganization) => {
    const database = createMockDatabase();
    const query = buildChatThumbnailQuery(
      transactionDouble({ select: database.select.bind(database) }),
      null,
      includeOrganization,
    );
    const { sql } = query.toSQL();
    expect(sql).toContain(
      'inner join "chat_threads" on "user_files"."thread_id" = "chat_threads"."id"',
    );
    expect(sql).toMatch(
      /^select .*"chat_threads"."organization_id".* from "user_files"/u,
    );
  },
);
