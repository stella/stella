import { panic, Result } from "better-result";
import { afterEach, describe, expect, jest, test } from "bun:test";
import {
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  rm,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import { chatToolLabel } from "@stll/api-contract/chat-tool-activity";
import {
  encodeLocalRunDocument,
  LOCAL_RUN_DOCUMENT_HEADER,
  type LocalRunDocument,
  localRunHoldsFile,
} from "@stll/api-contract/local-run-documents";
import type { Fetcher } from "@stll/fetch";
import { sha256Hex } from "@stll/sha256/bun";
import { useFakeTimers } from "@stll/test-kit";

import { listStellaTools } from "../harness/stella-tools";
import { mcpToolCallName } from "../harness/tool-parts";
import {
  COPY_DOCUMENTS_TOOL_NAME,
  createDocumentCopies,
  type DocumentCopiesOptions,
  documentCopiesRoot,
} from "./document-copies";
import { startMcpProxy } from "./mcp-proxy";

const MIB = 1024 * 1024;
/** Longer than any copy a test lets run. */
const LONG_WAIT_MS = 24 * 60 * 60_000;
const RUN_ID = "0b6f5c8e-2d3a-4f1b-9c7e-5a4d3b2c1e0f";
const API = "https://api.example";

const cleanups: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0)) {
    await cleanup();
  }
});

const newFolder = async () => {
  const runs = await mkdtemp(path.join(tmpdir(), "document-copies-"));
  cleanups.push(async () => await rm(runs, { recursive: true, force: true }));
  const chat = path.join(runs, "chat");
  await mkdir(chat);
  return { runs, chat };
};

type Stored = { text?: string; body?: BodyInit; sizeBytes?: number };

/** stella as the copier sees it: documents by id, and what it was asked. */
const stella = (documents: Record<string, Stored>) => {
  const seen: { authorization: string | null; url: URL }[] = [];
  const sent: string[] = [];
  const answer: Fetcher = async (input, init) => {
    const url = new URL(input instanceof Request ? input.url : input);
    const headers = new Headers(init?.headers);
    seen.push({ authorization: headers.get("authorization"), url });
    const documentId = url.pathname.split("/").at(-2) ?? "";
    const stored = documents[documentId];
    if (stored === undefined) {
      return Response.json(
        { message: "Document not found", code: "not_found", hint: "List them" },
        { status: 404 },
      );
    }
    const { text = "contents" } = stored;
    const described: LocalRunDocument = {
      documentId,
      matterId: crypto.randomUUID(),
      versionId: crypto.randomUUID(),
      fileId: documentId,
      name: "Lease.docx",
      path: `attachments/${documentId}/Lease.docx`,
      sizeBytes: stored.sizeBytes ?? text.length,
      sha256: sha256Hex(text),
      scanWarnings: [],
    };
    const answerHeaders = {
      [LOCAL_RUN_DOCUMENT_HEADER]: encodeLocalRunDocument(described),
    };
    if (localRunHoldsFile(headers.get("if-none-match"), documentId)) {
      return new Response(null, { status: 304, headers: answerHeaders });
    }
    if (described.sizeBytes > Number(url.searchParams.get("maxBytes"))) {
      return Response.json(
        { message: "Too large", code: "document_too_large" },
        { status: 413 },
      );
    }
    sent.push(documentId);
    return await Promise.resolve(
      new Response(stored.body ?? text, { headers: answerHeaders }),
    );
  };
  return { answer, seen, sent };
};

const copierFor = (
  fetcher: Fetcher,
  chat: string,
  overrides: Partial<DocumentCopiesOptions> = {},
) =>
  createDocumentCopies({
    apiOrigin: API,
    ended: new AbortController().signal,
    fetch: fetcher,
    freeBytes: async () => await Promise.resolve(100 * 1024 * MIB),
    root: chat,
    runId: RUN_ID,
    token: () => "run-token",
    workspaceDir: chat,
    ...overrides,
  });

const copy = async (
  copier: ReturnType<typeof createDocumentCopies>,
  documentIds: readonly string[],
): Promise<{
  files: { path: string; status: string }[];
  not_copied: { document_id: string; code: string }[];
}> => {
  const { content } = await copier.call({ document_ids: documentIds });
  const answer: Awaited<ReturnType<typeof copy>> = JSON.parse(
    content.at(0)?.text ?? panic("An answer without text"),
  );
  return answer;
};

describe("copying documents into a run's folder", () => {
  test("bytes other than the stored ones leave nothing in the folder or beside it", async () => {
    const id = crypto.randomUUID();
    const { runs, chat } = await newFolder();
    const { answer } = stella({ [id]: { text: "contents", body: "c0ntents" } });

    const outcome = await copy(copierFor(answer, chat), [id]);

    expect(outcome).toMatchObject({
      files: [],
      not_copied: [{ document_id: id, code: "not_copied" }],
    });
    expect(await readdir(chat)).toEqual([]);
    expect(await readdir(runs)).toEqual(["chat"]);
  });

  test("a run stopped mid-copy leaves no half file, and copies nothing after", async () => {
    const id = crypto.randomUUID();
    const { runs, chat } = await newFolder();
    const sending = Promise.withResolvers<null>();
    const body = new ReadableStream<Uint8Array>({
      start: (controller) => controller.enqueue(new Uint8Array([99, 111])),
      pull: () => sending.resolve(null),
    });
    const { answer, seen } = stella({ [id]: { body } });
    const ended = new AbortController();
    const copier = copierFor(answer, chat, { ended: ended.signal });

    const copying = copy(copier, [id]);
    await sending.promise;
    ended.abort();

    expect((await copying).not_copied).toMatchObject([{ code: "run_over" }]);
    expect((await copy(copier, [id])).not_copied).toMatchObject([
      { code: "run_over" },
    ]);
    expect(seen).toHaveLength(1);
    expect(await readdir(chat)).toEqual([]);
    expect(await readdir(runs)).toEqual(["chat"]);
  });

  test("a call answers before a slow file has arrived, and the next one finds it", async () => {
    const id = crypto.randomUUID();
    const { chat } = await newFolder();
    const arrives = Promise.withResolvers<null>();
    const body = new ReadableStream<Uint8Array>({
      pull: async (controller) => {
        await arrives.promise;
        controller.enqueue(new TextEncoder().encode("contents"));
        controller.close();
      },
    });
    const { answer, seen } = stella({ [id]: { body } });
    const copier = copierFor(answer, chat, { callWaitMs: 1 });

    expect((await copy(copier, [id])).not_copied).toMatchObject([
      { code: "still_copying" },
    ]);
    const patient = copierFor(answer, chat);
    arrives.resolve(null);
    // The first call's copy goes on by itself; it is not asked for again.
    let landed: Awaited<ReturnType<typeof copy>>;
    do {
      landed = await copy(copier, [id]);
    } while (landed.files.length === 0);
    expect(seen.length).toBeLessThanOrEqual(2);
    expect((await copy(patient, [id])).files).toMatchObject([
      { status: "already_there" },
    ]);
  });

  test("a slow file that keeps coming arrives whole, however long it takes", async () => {
    const id = crypto.randomUUID();
    const { chat } = await newFolder();
    const text = "x".repeat(200);
    let sent = 0;
    using _timers = useFakeTimers();
    // Pulled only while the copy waits for a piece: over an hour in all.
    const body = new ReadableStream<Uint8Array>(
      {
        pull: (controller) => {
          jest.advanceTimersByTime(20_000);
          if (sent === text.length) {
            controller.close();
            return;
          }
          sent += 1;
          controller.enqueue(new TextEncoder().encode("x"));
        },
      },
      { highWaterMark: 0 },
    );
    const { answer } = stella({ [id]: { body, text } });

    const copier = copierFor(answer, chat, { callWaitMs: LONG_WAIT_MS });
    expect((await copy(copier, [id])).files).toMatchObject([
      { status: "copied" },
    ]);
  });

  test("a file that stops arriving ends with its own reason and leaves nothing", async () => {
    const id = crypto.randomUUID();
    const { chat, runs } = await newFolder();
    let sent = false;
    using _timers = useFakeTimers();
    const body = new ReadableStream<Uint8Array>(
      {
        pull: async (controller) => {
          if (!sent) {
            sent = true;
            controller.enqueue(new TextEncoder().encode("cont"));
            return;
          }
          jest.advanceTimersByTime(60_000);
          await Promise.withResolvers<null>().promise;
        },
      },
      { highWaterMark: 0 },
    );
    const { answer } = stella({ [id]: { body } });

    const copier = copierFor(answer, chat, { callWaitMs: LONG_WAIT_MS });
    expect((await copy(copier, [id])).not_copied).toMatchObject([
      { code: "stalled" },
    ]);
    expect(await readdir(runs)).toEqual([path.basename(chat)]);
  });

  test("two calls for one document share its copy, and a later one looks again", async () => {
    const id = crypto.randomUUID();
    const { chat } = await newFolder();
    const { answer, seen } = stella({ [id]: {} });
    const copier = copierFor(answer, chat);

    const together = await Promise.all([
      copy(copier, [id]),
      copy(copier, [id]),
    ]);
    expect(together.map(({ files }) => files)).toMatchObject([
      [{ status: "copied" }],
      [{ status: "copied" }],
    ]);
    expect(seen).toHaveLength(1);
    expect((await copy(copier, [id])).files).toMatchObject([
      { status: "already_there" },
    ]);
  });

  test("three files are copied at once, however many are asked for", async () => {
    const ids = Array.from({ length: 8 }, () => crypto.randomUUID());
    const { chat } = await newFolder();
    const { answer } = stella(Object.fromEntries(ids.map((id) => [id, {}])));
    let asked = 0;
    const threeAsked = Promise.withResolvers<null>();
    const answers = Promise.withResolvers<null>();
    const held: Fetcher = async (input, init) => {
      asked += 1;
      if (asked === 3) {
        threeAsked.resolve(null);
      }
      await answers.promise;
      return await answer(input, init);
    };
    const copier = copierFor(held, chat, { callWaitMs: 1 });

    await copy(copier, ids);
    await threeAsked.promise;
    // Another call for all of them starts no copy beyond the three.
    expect((await copy(copier, ids)).not_copied).toHaveLength(8);
    expect(asked).toBe(3);

    answers.resolve(null);
    let landed: Awaited<ReturnType<typeof copy>>;
    do {
      landed = await copy(copier, ids);
    } while (landed.files.length < ids.length);
    expect(landed.not_copied).toEqual([]);
  });

  test("the disk's free space and the run's limit each have their own reason", async () => {
    const ids = Array.from({ length: 3 }, () => crypto.randomUUID());
    const { chat } = await newFolder();
    const { answer } = stella({ [ids[0] ?? ""]: { sizeBytes: 100 * MIB } });
    const full = copierFor(answer, chat, {
      freeBytes: async () => await Promise.resolve(600 * MIB),
    });
    expect((await copy(full, ids.slice(0, 1))).not_copied).toMatchObject([
      { code: "disk_full" },
    ]);

    const [, first = "", second = ""] = ids;
    const two = stella({ [first]: {}, [second]: {} });
    const bounded = copierFor(two.answer, chat, { runMaxBytes: 12 });
    expect((await copy(bounded, [first])).files).toHaveLength(1);
    expect((await copy(bounded, [second])).not_copied).toMatchObject([
      { code: "run_limit" },
    ]);
  });

  test("files asked for together share the run's limit", async () => {
    const [first, second] = [crypto.randomUUID(), crypto.randomUUID()];
    const { chat } = await newFolder();
    const { answer } = stella({ [first]: {}, [second]: {} });
    // Both are asked for before either answer, so each had room when asked.
    let asked = 0;
    const bothAsked = Promise.withResolvers<null>();
    const together: Fetcher = async (input, init) => {
      asked += 1;
      if (asked === 2) {
        bothAsked.resolve(null);
      }
      await bothAsked.promise;
      return await answer(input, init);
    };
    const bounded = copierFor(together, chat, { runMaxBytes: 12 });
    const { files, not_copied } = await copy(bounded, [first, second]);
    expect(files).toHaveLength(1);
    expect(not_copied).toMatchObject([{ code: "run_limit" }]);
  });

  test("a copy on its way holds its room on the disk", async () => {
    const [first, second] = [crypto.randomUUID(), crypto.randomUUID()];
    const { chat } = await newFolder();
    const pulled = Promise.withResolvers<null>();
    const body = new ReadableStream<Uint8Array>({
      pull: () => pulled.resolve(null),
    });
    const { answer } = stella({
      [first]: { body, sizeBytes: 100 * MIB },
      [second]: { sizeBytes: 100 * MIB },
    });
    const ended = new AbortController();
    const copier = copierFor(answer, chat, {
      callWaitMs: 1,
      ended: ended.signal,
      freeBytes: async () => await Promise.resolve((512 + 150) * MIB),
    });
    await copy(copier, [first]);
    await pulled.promise;

    let answered: Awaited<ReturnType<typeof copy>>;
    do {
      answered = await copy(copier, [second]);
    } while (answered.not_copied.at(0)?.code === "still_copying");
    expect(answered.not_copied).toMatchObject([{ code: "disk_full" }]);
    ended.abort();
  });

  test("a file already there is not sent again, however many others are", async () => {
    const id = crypto.randomUUID();
    const { chat } = await newFolder();
    const held = [
      id,
      ...Array.from({ length: 400 }, () => crypto.randomUUID()),
    ];
    await Promise.all(
      held.map(
        async (fileId) =>
          await mkdir(path.join(chat, "attachments", fileId), {
            recursive: true,
          }),
      ),
    );
    await writeFile(path.join(chat, "attachments", id, "Lease.docx"), "mine");
    const { answer, sent } = stella({ [id]: {} });

    expect((await copy(copierFor(answer, chat), [id])).files).toMatchObject([
      { status: "already_there" },
    ]);
    expect(sent).toEqual([]);
  });

  test("a stella without the route is said to have no such files yet", async () => {
    const { chat } = await newFolder();
    const older: Fetcher = async () =>
      await Promise.resolve(
        Response.json({ message: "Not found" }, { status: 404 }),
      );
    const { not_copied } = await copy(copierFor(older, chat), [
      crypto.randomUUID(),
    ]);
    expect(not_copied).toMatchObject([
      {
        code: "not_available",
        hint: expect.stringContaining("read_document"),
      },
    ]);
  });

  test("the token goes to stella alone and names no file it was not asked for", async () => {
    const id = crypto.randomUUID();
    const { chat } = await newFolder();
    const { answer, seen } = stella({ [id]: {} });
    await copy(copierFor(answer, chat), [id, id]);
    expect(seen).toHaveLength(1);
    expect(seen[0]?.url.origin).toBe(API);
    expect(seen[0]?.url.pathname).toBe(
      `/v1/chat/local-runs/${RUN_ID}/documents/${id}/file`,
    );
    expect(seen[0]?.authorization).toBe("Bearer run-token");
  });

  test("a run in a folder the member linked puts nothing there", async () => {
    const id = crypto.randomUUID();
    const { runs, chat } = await newFolder();
    const linked = await mkdtemp(path.join(tmpdir(), "linked-"));
    cleanups.push(async () => await rm(linked, { recursive: true }));
    const cacheDir = path.join(runs, "chat.cache");
    await mkdir(cacheDir);
    const beside = {
      cacheDir,
      stepOutputDir: path.join(runs, "chat.step-outputs"),
    };
    expect(documentCopiesRoot({ ...beside, workspaceDir: chat })).toBe(chat);
    const root = documentCopiesRoot({ ...beside, workspaceDir: linked });

    const { files } = await copy(
      copierFor(stella({ [id]: {} }).answer, chat, {
        root,
        workspaceDir: linked,
      }),
      [id],
    );

    expect(await readdir(linked)).toEqual([]);
    const at = files[0]?.path ?? panic("Nothing copied");
    expect(at.startsWith(cacheDir)).toBe(true);
    expect(await readFile(at, "utf-8")).toBe("contents");
  });

  test("arguments that are not document ids are refused with what to pass", async () => {
    const { chat } = await newFolder();
    const { answer, seen } = stella({});
    const copier = copierFor(answer, chat);
    for (const args of [
      undefined,
      { document_ids: [] },
      { document_ids: ["../../etc"] },
      { document_ids: Array.from({ length: 21 }, () => crypto.randomUUID()) },
      { document_ids: [crypto.randomUUID()], path: "/tmp" },
    ]) {
      expect(await copier.call(args)).toMatchObject({ isError: true });
    }
    expect(seen).toEqual([]);
  });
});

describe("the tool among stella's own", () => {
  const serving = async () => {
    const forwarded: string[] = [];
    const api = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch: async (request) => {
        const body = await request.text();
        forwarded.push(body);
        return Response.json({
          jsonrpc: "2.0",
          id: 1,
          result: {
            tools: [
              { name: "read_document", annotations: { readOnlyHint: true } },
              { name: "save_document", annotations: { readOnlyHint: false } },
            ],
          },
        });
      },
    });
    const proxy = startMcpProxy({ apiOrigin: api.url.origin });
    cleanups.push(async () => {
      await proxy.stop();
      await api.stop(true);
    });
    const { chat } = await newFolder();
    const id = crypto.randomUUID();
    await writeFile(path.join(chat, "own.txt"), "the agent's");
    const run = {
      runId: RUN_ID,
      serverName: "stella",
      upstreamUrl: `${api.url.origin}/mcp`,
      token: "run-token",
      expiresAt: "2026-10-28T12:00:00.000Z",
      documents: copierFor(stella({ [id]: {} }).answer, chat),
    };
    const binding = proxy.register(run);
    if (Result.isError(binding)) {
      return panic(binding.error.message);
    }
    return { binding: binding.value, chat, forwarded, id, proxy, run };
  };

  const callTool = async (
    { url, token }: { url: string; token: string },
    id: string,
  ) =>
    await fetch(url, {
      method: "POST",
      headers: { authorization: `Bearer ${token}` },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 7,
        method: "tools/call",
        params: {
          name: COPY_DOCUMENTS_TOOL_NAME,
          arguments: { document_ids: [id] },
        },
      }),
    });

  test("has a title of its own under the name a chat keeps its calls by", () => {
    const name = mcpToolCallName({
      server: "stella",
      stellaServer: "stella",
      tool: COPY_DOCUMENTS_TOOL_NAME,
    });
    expect(chatToolLabel(name)).toBe(COPY_DOCUMENTS_TOOL_NAME);
  });

  test("is listed as a read, as read_document is, and answered here", async () => {
    const { binding, chat, forwarded, id } = await serving();

    const listed = Result.unwrap(await listStellaTools(binding));
    expect([...(listed.all ?? [])]).toEqual([
      "read_document",
      "save_document",
      COPY_DOCUMENTS_TOOL_NAME,
    ]);
    expect([...listed.reads]).toEqual([
      "read_document",
      COPY_DOCUMENTS_TOOL_NAME,
    ]);

    const answered = await callTool(binding, id);
    expect(await answered.json()).toMatchObject({ jsonrpc: "2.0", id: 7 });
    expect(forwarded).toHaveLength(1);
    expect((await readdir(chat)).toSorted()).toEqual([
      "attachments",
      "own.txt",
    ]);
  });

  test("goes with its run: a parked process copies nothing", async () => {
    const { binding, chat, id, proxy } = await serving();
    proxy.park(RUN_ID);
    expect((await callTool(binding, id)).status).toBe(404);
    expect(await readdir(chat)).toEqual(["own.txt"]);
  });
});
