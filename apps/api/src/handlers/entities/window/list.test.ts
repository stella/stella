import { expect, test } from "bun:test";

import { encodeEntitiesWindowCursor } from "@/api/lib/entities/window-cursor";
import {
  createTestHandlerContext,
  NO_AUDIT,
  NO_DB,
} from "@/api/tests/helpers/handler-context";

import readEntitiesWindow from "./list";

// The rows and pages themselves are read in ../list-organizer.test.ts.

test.each<[string, { propertyId: string; desc: boolean }[], string]>([
  ["date", [{ propertyId: "_due-date", desc: false }], "2026-99-99"],
  ["moment", [], "2026-13-40T25:61:61.999999"],
])(
  "a cursor with an impossible %s is refused before anything is read",
  async (_label, sorts, value) => {
    const answer: unknown = await readEntitiesWindow.handler(
      createTestHandlerContext<
        Parameters<typeof readEntitiesWindow.handler>[0]
      >({
        audit: NO_AUDIT,
        safeDb: NO_DB,
        scopedDb: NO_DB,
        body: {
          limit: 2,
          filters: [],
          sorts,
          cursor: encodeEntitiesWindowCursor([value, "doc_1"]),
          fieldMode: "visible",
          fieldIds: [],
        },
      }),
    );

    expect(answer).toEqual({
      code: 400,
      response: { message: "Invalid cursor" },
    });
  },
);
