import { panic } from "better-result";
import {
  afterAll,
  afterEach,
  beforeAll,
  describe,
  expect,
  setDefaultTimeout,
  test,
} from "bun:test";
import { mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import { createDocumentCopies } from "@stll/agent-engine";

import {
  bytesOf,
  type RunDocumentsApi,
  type StartedRun,
  startRunDocumentsApi,
} from "@/api/tests/helpers/run-documents";

/**
 * A run on the member's computer copies a matter's original files: the
 * computer's own copier against the API's route, behind the API's pipeline.
 */

// timeout: a migrated embedded PostgreSQL with forced row-level security.
setDefaultTimeout(120_000);

let api: RunDocumentsApi;
const folders: string[] = [];

const newFolder = async () => {
  const runs = await mkdtemp(path.join(tmpdir(), "run-documents-"));
  folders.push(runs);
  return await mkdtemp(path.join(runs, "chat-"));
};

const copierOf = (
  { runId, token }: StartedRun,
  workspaceDir: string,
  ended = new AbortController().signal,
) =>
  createDocumentCopies({
    apiOrigin: api.origin,
    ended,
    root: workspaceDir,
    runId,
    token: () => token,
    workspaceDir,
  });

type Answer = {
  files: { document_id: string; path: string; status: string }[];
  not_copied: { document_id: string; code: string; hint: string }[];
};

const copy = async (
  copier: ReturnType<typeof createDocumentCopies>,
  documentIds: readonly string[],
): Promise<Answer> => {
  const { content } = await copier.call({ document_ids: documentIds });
  const answer: Answer = JSON.parse(
    content.at(0)?.text ?? panic("An answer without text"),
  );
  return answer;
};

beforeAll(async () => {
  api = await startRunDocumentsApi();
});

afterEach(async () => {
  await api.reset();
});

afterAll(async () => {
  await api.stop();
  await Promise.all(
    folders.map(async (folder) => await rm(folder, { recursive: true })),
  );
});

describe("a run copying a matter's original files", () => {
  test("the bytes on disk are the stored ones, each file under its document, recorded once", async () => {
    const run = await api.startRun();
    const lease = await api.addDocument({
      bytes: bytesOf("lease \u0000 bytes"),
    });
    const annex = await api.addDocument({ bytes: bytesOf("annex") });
    const folder = await newFolder();

    const answer = await copy(copierOf(run, folder), [
      lease.entityId,
      annex.entityId,
    ]);

    expect(answer.not_copied).toEqual([]);
    expect(answer.files).toMatchObject([
      {
        document_id: lease.entityId,
        matter_id: api.ids.wsA1,
        version_id: lease.versionId,
        path: `attachments/${lease.fileId}/Smlouva o dílo.docx`,
        status: "copied",
      },
      { document_id: annex.entityId, version_id: annex.versionId },
    ]);
    const onDisk = await Promise.all(
      answer.files.map(
        async (file) => await readFile(path.join(folder, file.path), "utf-8"),
      ),
    );
    expect(onDisk).toEqual(["lease \u0000 bytes", "annex"]);
    expect(await api.deliveriesOf(lease.entityId)).toMatchObject([
      {
        userId: api.ids.userA1,
        metadata: { destination: "local_run", runId: run.runId },
      },
    ]);
  });

  test("a file already there keeps the agent's changes and is not recorded again, until it is gone", async () => {
    const run = await api.startRun();
    const { entityId } = await api.addDocument();
    const folder = await newFolder();
    const copier = copierOf(run, folder);
    const [first] = (await copy(copier, [entityId])).files;
    const target = path.join(folder, first?.path ?? panic("Nothing copied"));
    await writeFile(target, "edited by the agent");

    const again = await copy(copier, [entityId]);

    expect(again.files).toMatchObject([{ status: "already_there" }]);
    expect(await readFile(target, "utf-8")).toBe("edited by the agent");
    expect(await api.deliveriesOf(entityId)).toHaveLength(1);

    await rm(target);
    expect((await copy(copier, [entityId])).files).toMatchObject([
      { status: "copied" },
    ]);
    expect(await api.deliveriesOf(entityId)).toHaveLength(2);
  });

  test("a new version lands beside the copied one", async () => {
    const run = await api.startRun();
    const { entityId } = await api.addDocument({ bytes: bytesOf("first") });
    const folder = await newFolder();
    const copier = copierOf(run, folder);
    const before = await copy(copier, [entityId]);
    await api.addVersion(entityId, 2, { bytes: bytesOf("second") });
    const after = await copy(copier, [entityId]);

    const texts = await Promise.all(
      [...before.files, ...after.files].map(
        async (file) => await readFile(path.join(folder, file.path), "utf-8"),
      ),
    );
    expect(texts).toEqual(["first", "second"]);
  });

  test("each file that cannot be copied is named with its own reason, and the others arrive", async () => {
    const run = await api.startRun();
    const good = await api.addDocument();
    const locked = await api.addDocument({ encrypted: true });
    const folderEntity = await api.addEntity("folder");
    const empty = await api.addEntity("document");
    const large = await api.addDocument({ sizeBytes: 201 * 1024 * 1024 });
    const unknown = Bun.randomUUIDv7();
    const folder = await newFolder();

    const answer = await copy(copierOf(run, folder), [
      good.entityId,
      locked.entityId,
      folderEntity,
      empty,
      large.entityId,
      unknown,
    ]);

    expect(answer.files.map((file) => file.document_id)).toEqual([
      good.entityId,
    ]);
    expect(
      answer.not_copied.map((entry) => [entry.document_id, entry.code]),
    ).toEqual([
      [locked.entityId, "encrypted_content"],
      [folderEntity, "validation_error"],
      [empty, "validation_error"],
      [large.entityId, "document_too_large"],
      [unknown, "not_found"],
    ]);
    expect(answer.not_copied.every(({ hint }) => hint.length > 0)).toBe(true);
    expect(await readdir(path.join(folder, "attachments"))).toEqual([
      good.fileId,
    ]);
    expect(await api.deliveriesOf(locked.entityId)).toEqual([]);
    expect(await api.deliveriesOf(large.entityId)).toEqual([]);
  });
});
