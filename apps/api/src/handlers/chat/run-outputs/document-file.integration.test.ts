import {
  afterAll,
  afterEach,
  beforeAll,
  describe,
  expect,
  setDefaultTimeout,
  test,
} from "bun:test";
import * as v from "valibot";

import {
  decodeLocalRunDocument,
  LOCAL_RUN_DOCUMENT_HEADER,
  LOCAL_RUN_DOCUMENT_MAX_BYTES,
  localRunDocumentFilePath,
  localRunHeldFilesHeader,
} from "@stll/api-contract/local-run-documents";

import {
  bytesOf,
  type RunDocumentsApi,
  type StartedRun,
  startRunDocumentsApi,
} from "@/api/tests/helpers/run-documents";
import { runStandingAnswers } from "@/api/tests/helpers/run-standing-answers";

// timeout: a migrated embedded PostgreSQL with forced row-level security.
setDefaultTimeout(120_000);

let api: RunDocumentsApi;

beforeAll(async () => {
  api = await startRunDocumentsApi();
});

afterEach(async () => {
  await api.reset();
});

afterAll(async () => {
  await api.stop();
});

type Asked = { held?: readonly string[]; maxBytes?: number };

const ask = async (
  { runId, token }: StartedRun,
  documentId: string,
  { held, maxBytes }: Asked = {},
) => {
  const url = new URL(localRunDocumentFilePath(runId, documentId), api.origin);
  if (maxBytes !== undefined) {
    url.searchParams.set("maxBytes", String(maxBytes));
  }
  return await fetch(url, {
    headers: {
      authorization: `Bearer ${token}`,
      ...(held === undefined
        ? {}
        : { "if-none-match": localRunHeldFilesHeader(held) }),
    },
  });
};

const issuesSchema = v.object({
  issues: v.array(v.object({ path: v.string() })),
});

const refusalSchema = v.object({
  code: v.optional(v.string()),
  hint: v.optional(v.string(), ""),
});

/** The status and code of a refusal, and whether it says what to do. */
const refusalOf = async (response: Response) => {
  const { code, hint } = v.parse(refusalSchema, await response.json());
  return [response.status, code, hint !== ""];
};

describe("a document's original file for a run", () => {
  test("is the stored one, described by its document and version, and recorded once", async () => {
    const run = await api.startRun();
    const fileName = "契約書 – ujednání č. 5.docx";
    const { entityId, fileId, versionId } = await api.addDocument({
      bytes: bytesOf("lease \u0000 bytes"),
      fileName,
      scanWarnings: ["Contains macros"],
    });

    const response = await ask(run, entityId);

    expect(await response.text()).toBe("lease \u0000 bytes");
    expect(response.headers.get("cache-control")).toContain("private");
    expect(
      decodeLocalRunDocument(response.headers.get(LOCAL_RUN_DOCUMENT_HEADER)),
    ).toMatchObject({
      documentId: entityId,
      matterId: api.ids.wsA1,
      versionId,
      name: fileName,
      path: `attachments/${fileId}/${fileName}`,
      scanWarnings: ["Contains macros"],
    });
    expect(await api.deliveriesOf(entityId)).toMatchObject([
      {
        userId: api.ids.userA1,
        metadata: { destination: "local_run", runId: run.runId },
      },
    ]);
  });

  test("is sent while the run is going, and not once it is stopping or ended", async () => {
    const run = await api.startRun();
    const { entityId } = await api.addDocument();
    const answers = await runStandingAnswers({
      ask: async () => await ask(run, entityId),
      owner: { organizationId: api.ids.orgA, userId: api.ids.userA1 },
      runId: run.runId,
      testDb: api.testDb,
    });
    expect(answers).toEqual({ going: 200, stopping: 404, ended: 404 });
    expect(await api.deliveriesOf(entityId)).toHaveLength(1);
  });

  test("is described and neither sent nor recorded when the computer holds it", async () => {
    const run = await api.startRun();
    const { entityId, fileId } = await api.addDocument();
    const others = Array.from({ length: 150 }, () => Bun.randomUUIDv7());

    for (const held of [[fileId], [others[0] ?? "", fileId], others]) {
      // await-in-loop: each answer is judged with what it recorded.
      const response = await ask(run, entityId, { held });
      expect(response.status).toBe(304);
      expect(
        decodeLocalRunDocument(response.headers.get(LOCAL_RUN_DOCUMENT_HEADER)),
      ).toMatchObject({ fileId, scanWarnings: [] });
    }
    expect(await api.deliveriesOf(entityId)).toEqual([]);

    const sent = await ask(run, entityId, { held: others.slice(0, 1) });
    expect(await sent.text()).toBe("the stored file");
    expect(await api.deliveriesOf(entityId)).toHaveLength(1);
  });

  test("is refused with its own reason when there is none to send", async () => {
    const run = await api.startRun();
    const { entityId: small } = await api.addDocument();
    const { entityId: locked } = await api.addDocument({ encrypted: true });
    const { entityId: large } = await api.addDocument({
      sizeBytes: LOCAL_RUN_DOCUMENT_MAX_BYTES + 1,
    });

    expect(await refusalOf(await ask(run, locked))).toEqual([
      422,
      "encrypted_content",
      true,
    ]);
    for (const kind of ["folder", "document"] as const) {
      // await-in-loop: one refusal after the other.
      const entityId = await api.addEntity(kind);
      const response = await ask(run, entityId);
      expect(
        v.parse(issuesSchema, await response.clone().json()).issues,
      ).toMatchObject([{ path: "documentId" }]);
      expect(await refusalOf(response)).toEqual([
        422,
        "validation_error",
        true,
      ]);
    }
    for (const response of [
      await ask(run, large),
      await ask(run, small, { maxBytes: 3 }),
    ]) {
      expect(await refusalOf(response)).toEqual([
        413,
        "document_too_large",
        false,
      ]);
    }
    expect(await refusalOf(await ask(run, Bun.randomUUIDv7()))).toEqual([
      404,
      "not_found",
      true,
    ]);
    expect(await api.deliveriesOf(large)).toEqual([]);
    expect(await api.deliveriesOf(small)).toEqual([]);
  });

  test("of a matter the member no longer reaches is an unknown document", async () => {
    const run = await api.startRun();
    const { entityId } = await api.addDocument();
    const { wsA1, wsA2 } = api.ids;

    // Also while the database would still let the member read the matter.
    for (const visible of [[wsA2], [wsA1, wsA2]]) {
      api.setReach({ accessible: [wsA2], visible });
      // await-in-loop: what the member reaches is set for one request.
      expect(await refusalOf(await ask(run, entityId))).toEqual([
        404,
        "not_found",
        true,
      ]);
    }
    expect(await api.deliveriesOf(entityId)).toEqual([]);
  });

  test("is refused once the chat is anonymized, also when the run began before", async () => {
    const run = await api.startRun();
    const { entityId } = await api.addDocument();
    await api.setAnonymized(true);

    expect(await refusalOf(await ask(run, entityId))).toEqual([
      403,
      "forbidden",
      true,
    ]);
    expect(await api.deliveriesOf(entityId)).toEqual([]);
  });

  test("goes to an open run with its own token and the read scope only", async () => {
    const { entityId } = await api.addDocument();
    const over = await api.startRun();
    await api.finishRun(over);
    const mine = await api.startRun();
    const other = await api.startRun();
    const narrow = await api.startRun({ scope: "stella:chat" });

    const answers = await Promise.all(
      [over, { runId: mine.runId, token: other.token }, narrow].map(
        async (run) => await refusalOf(await ask(run, entityId)),
      ),
    );

    expect(answers.map(([status]) => status)).toEqual([404, 403, 403]);
    // A 404 with a code: a computer reads one without as a missing route.
    expect(answers.at(0)?.at(1)).toBe("not_found");
    expect(await api.deliveriesOf(entityId)).toEqual([]);
  });
});
