import { Result } from "better-result";
import { expect, test } from "bun:test";
import { Temporal } from "temporal-polyfill/full";
import * as v from "valibot";

import { ENTITY_KINDS } from "@stll/api-contract";
import { PDF_MIME_TYPE } from "@stll/api-contract/mime-types";

import { NO_ANNOUNCED_FIELDS } from "@/test-support/request-fields";

import { readMatterOverview } from "./matter-overview";

const document = (entityId: string) => ({
  createdAt: "2026-10-01T08:00:00.000Z",
  entityId,
  fields: [
    {
      content: { fileName: entityId, mimeType: PDF_MIME_TYPE, type: "file" },
      propertyId: "files",
    },
  ],
  kind: "document",
  name: entityId,
  updatedAt: "2026-10-20T08:00:00.000Z",
});

const task = (id: string) => ({
  dueDate: "2026-10-28",
  id,
  matterId: "m1",
  matterName: "Matter",
  name: id,
  updatedAt: "2026-10-20T08:00:00.000Z",
});

/** The overview over a server with `tasks` and `documents` to answer. */
const overviewFrom = async (answers: {
  readonly documents: Response;
  readonly tasks: Response;
}) => {
  const asked: { body: unknown; url: string }[] = [];
  const overview = await readMatterOverview({
    fetch: async (url, init) => {
      const address = url;
      const body: unknown =
        typeof init?.body === "string" ? JSON.parse(init.body) : undefined;
      asked.push({ body, url: address });
      return await Promise.resolve(
        address.includes("/v1/tasks") ? answers.tasks : answers.documents,
      );
    },
    fileField: Promise.resolve("files"),
    matterId: "m1",
    source: {
      accessToken: async () => await Promise.resolve(Result.ok("token")),
      invalidate: () => undefined,
      requestFields: NO_ANNOUNCED_FIELDS,
      session: () => ({
        clientId: "phone",
        issuer: "https://example.test/api/auth",
        refreshToken: "refresh",
        resource: "https://example.test/v1",
        serverUrl: "https://example.test",
        signInId: "sign-in",
        tokenEndpoint: "https://example.test/token",
        userId: "member",
      }),
    },
    today: Temporal.PlainDate.from("2026-10-28"),
  });
  return { asked, overview };
};

test("asks for the matter's open tasks and the documents changed last", async () => {
  const { asked, overview } = await overviewFrom({
    documents: Response.json({
      items: [document("a.pdf"), document("b.pdf")],
      nextCursor: null,
    }),
    tasks: Response.json({
      items: ["1", "2", "3", "4", "5"].map(task),
      nextCursor: null,
    }),
  });
  const documents = overview.documents.unwrap();
  const tasks = overview.tasks.unwrap();
  expect(documents.map(({ format }) => format?.label)).toEqual(["PDF", "PDF"]);
  expect(tasks.map(({ id }) => id)).toEqual(["1", "2", "3", "4"]);

  const tasksUrl = asked.find(({ url }) => url.includes("/v1/tasks"))?.url;
  expect(tasksUrl).toContain("matterId=m1");
  expect(tasksUrl).toContain("assignee=any");
  const query = asked.find(({ body }) => body !== undefined)?.body;
  expect(query).toMatchObject({
    sorts: [{ desc: true, propertyId: "_updated-at" }],
  });
  const { excludedKinds } = v.parse(
    v.object({ excludedKinds: v.array(v.string()) }),
    query,
  );
  // Of all kinds a matter holds, only documents come back.
  expect(ENTITY_KINDS.filter((kind) => !excludedKinds.includes(kind))).toEqual([
    "document",
  ]);
});

test("a half that failed says so and leaves the other alone", async () => {
  const refused = () => Response.json({ message: "no" }, { status: 500 });
  const { overview: noDocuments } = await overviewFrom({
    documents: refused(),
    tasks: Response.json({ items: [task("1")], nextCursor: null }),
  });
  expect(Result.isError(noDocuments.documents)).toBe(true);
  expect(noDocuments.tasks.unwrap()).toHaveLength(1);
  const { overview: noTasks } = await overviewFrom({
    documents: Response.json({ items: [document("a.pdf")], nextCursor: null }),
    tasks: refused(),
  });
  expect(Result.isError(noTasks.tasks)).toBe(true);
  expect(noTasks.documents.unwrap()).toHaveLength(1);
});
