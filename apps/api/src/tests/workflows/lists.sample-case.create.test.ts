import { deepStrictEqual } from "node:assert";

import createSampleCase from "@/api/handlers/lists/sample-case/create";
import { SAMPLE_FACTS } from "@/api/handlers/lists/sample-case/sample-case.data";
import { testRlsWriteWorkflow } from "@/api/tests/helpers/rls-write-workflow";
import { withStaleSample } from "@/api/tests/helpers/sample-case-workflow";

testRlsWriteWorkflow(
  createSampleCase,
  "a sample that lost its document stays an ordinary list and the next load is complete",
  async (verify, fixture) => {
    await withStaleSample(
      fixture,
      async ({ input, read, userId, staleListId, readStoredIds, load }) => {
        const facts = SAMPLE_FACTS.length;
        const loaded = { userId, operation: "sample_case_loaded" };
        const stale = { id: staleListId, facts };
        const saved = (listId: string) => ({
          lists: new Set([
            { ...stale, sample: false },
            { id: listId, facts, sample: true },
          ]),
          documents: [
            { name: "Whitfield witness statement (sample).docx", stored: true },
          ],
          events: new Set([
            { ...loaded, resourceId: staleListId },
            {
              userId,
              resourceId: staleListId,
              operation: "sample_case_released",
            },
            { ...loaded, resourceId: listId },
          ]),
        });
        let listId = "";
        await verify({
          read,
          before: {
            lists: new Set([{ ...stale, sample: true }]),
            documents: [],
            events: new Set([{ ...loaded, resourceId: staleListId }]),
          },
          refused: input("intern"),
          refusal: {
            code: 403,
            response: { code: "forbidden", message: "Forbidden" },
          },
          retry: input("owner"),
          seededIds: [staleListId],
          createdResponse: {
            idKey: "listId",
            expected: (id) => ({ listId: id }),
            readStoredIds: async (id) => {
              listId = id;
              return await readStoredIds();
            },
          },
          created: saved,
        });
        // Loading a complete sample again answers it and changes nothing.
        deepStrictEqual(await load(), {
          code: undefined,
          value: { listId, ...(await readStoredIds()) },
        });
        deepStrictEqual(await read(), saved(listId));
      },
    );
  },
);
