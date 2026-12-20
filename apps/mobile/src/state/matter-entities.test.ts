import { Result } from "better-result";
import { describe, expect, test } from "bun:test";

import type { Fetch } from "@/connection/http";
import {
  createAccessTokenSource,
  createSessionStore,
  type StoredSession,
} from "@/connection/session";
import { ApiRequestError } from "@/state/api-request";
import { readEntityDetail } from "@/state/entity-detail";

import {
  appendEntityPage,
  applyEntityPage,
  changeMatterFile,
  EMPTY_ENTITIES_LOAD,
  ENTITY_PAGE_SIZE,
  entitySections,
  folderTrail,
  listFileDestinations,
  listMatterEntities,
  MATTER_FILTERS,
  type MatterEntity,
} from "./matter-entities";

const SESSION: StoredSession = {
  serverUrl: "https://stella.example.com",
  issuer: "https://stella.example.com/api/auth",
  clientId:
    "https://stella.example.com/v1/mcp/oauth/mobile-client-metadata.json",
  tokenEndpoint: "https://stella.example.com/api/auth/oauth2/token",
  resource: "https://stella.example.com/v1",
  signInId: "sign-in-1",
  refreshToken: "refresh-1",
  userId: "user-1",
};

const row = (entityId: string, kind: string): MatterEntity => ({
  entityId,
  kind,
  name: `${kind} ${entityId}`,
  createdAt: "2026-10-20T09:30:00.000Z",
  updatedAt: null,
  status: null,
  createdBy: null,
});

type Call = { url: string; token: string; body: unknown };

/** A server whose API answers with `respond`, and whose token endpoint mints numbered tokens. */
const server = (respond: (call: Call) => Response) => {
  const calls: (Call | "token")[] = [];
  let minted = 0;
  const fetch: Fetch = async (input, init) => {
    if (input === SESSION.tokenEndpoint) {
      minted += 1;
      calls.push("token");
      return Response.json({
        access_token: `access-${minted}`,
        expires_in: 900,
        refresh_token: `refresh-${minted + 1}`,
        token_type: "Bearer",
      });
    }
    const token = (
      new Headers(init?.headers).get("authorization") ?? ""
    ).replace(/^Bearer /u, "");
    const body: unknown =
      typeof init?.body === "string" ? JSON.parse(init.body) : undefined;
    const call = { url: input, token, body };
    calls.push(call);
    return respond(call);
  };
  return { fetch, calls };
};

const sourceFor = (fetch: Fetch) => {
  const store = createSessionStore({
    read: async () => SESSION,
    write: async () => {},
    prepareClear: async () => {},
    clear: async () => {},
  });
  return createAccessTokenSource({
    fetch,
    initialAccess: { token: "access-0", expiresAt: Number.MAX_SAFE_INTEGER },
    now: () => 0,
    session: SESSION,
    generation: store.generation(),
    store,
  });
};

describe("listing a matter's entities", () => {
  test("posts the page query and keeps the fields a row shows", async () => {
    const { fetch, calls } = server(() =>
      Response.json({
        items: [{ ...row("e1", "document"), fields: [], version: 3 }],
        limit: ENTITY_PAGE_SIZE,
        nextCursor: "next-1",
      }),
    );
    const result = await listMatterEntities({
      filter: "all",
      fetch,
      source: sourceFor(fetch),
      workspaceId: "matter 1",
      cursor: "cursor-0",
      fileFieldId: null,
    });
    expect(result.isOk() ? result.value : result.error._tag).toEqual({
      items: [row("e1", "document")],
      nextCursor: "next-1",
    });
    expect(calls).toEqual([
      {
        url: "https://stella.example.com/v1/entities/matter%201/query",
        token: "access-0",
        body: {
          limit: ENTITY_PAGE_SIZE,
          excludedKinds: ["message", "link"],
          fieldMode: "visible",
          fieldIds: [],
          cursor: "cursor-0",
        },
      },
    ]);
  });

  test("asks for the documents column and names each file's format", async () => {
    const { fetch, calls } = server(() =>
      Response.json({
        items: [
          {
            ...row("pdf", "document"),
            fields: [
              {
                propertyId: "files",
                content: {
                  type: "file",
                  mimeType: "application/pdf",
                  fileName: "smlouva",
                },
              },
            ],
          },
          {
            ...row("docx", "document"),
            fields: [
              {
                propertyId: "files",
                content: {
                  type: "file",
                  mimeType:
                    "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
                  fileName: "Dodatek 1",
                },
              },
            ],
          },
          { ...row("f1", "folder"), fields: [] },
        ],
        nextCursor: null,
      }),
    );
    const result = await listMatterEntities({
      filter: "all",
      fetch,
      source: sourceFor(fetch),
      workspaceId: "m",
      cursor: null,
      fileFieldId: "files",
    });
    expect(
      result.isOk()
        ? result.value.items.map((entity) => entity.format)
        : result.error._tag,
    ).toEqual([
      { kind: "pdf", mark: "pdf", label: "PDF" },
      { kind: "word", mark: "word", label: "DOCX" },
      undefined,
    ]);
    const [call] = calls;
    expect(call !== "token" && call?.body).toMatchObject({
      fieldIds: ["files"],
    });
  });

  test.each(MATTER_FILTERS)(
    "applies the %s filter before paging",
    async (filter) => {
      const rows = [
        row("f", "folder"),
        { ...row("d", "document"), parentId: "f" },
        row("t", "task"),
        row("m", "message"),
        row("l", "link"),
      ];
      const { fetch } = server(({ body }) => {
        if (
          typeof body !== "object" ||
          body === null ||
          !("excludedKinds" in body) ||
          !Array.isArray(body.excludedKinds)
        ) {
          return new Response(null, { status: 400 });
        }
        const { excludedKinds } = body;
        const matches = rows.filter(
          ({ kind }) => !excludedKinds.includes(kind),
        );
        const offset = "cursor" in body ? Number(body.cursor) : 0;
        return Response.json({
          items: matches.slice(offset, offset + 1),
          nextCursor: matches.length > offset + 1 ? String(offset + 1) : null,
        });
      });
      const source = sourceFor(fetch);
      let load = EMPTY_ENTITIES_LOAD;
      for (const _row of rows) {
        const result = await listMatterEntities({
          fetch,
          source,
          filter,
          workspaceId: "m",
          cursor: load.nextCursor,
          fileFieldId: null,
        });
        expect(result.isOk()).toBe(true);
        load = applyEntityPage(load, result, 0);
        if (load.nextCursor === null) {
          break;
        }
      }
      expect(load.nextCursor).toBeNull();
      const visible = entitySections(load.entities, new Set(["f"])).flatMap(
        ({ data }) => data.map(({ entity, depth }) => [entity.entityId, depth]),
      );
      expect(visible).toEqual(
        {
          all: [
            ["f", 0],
            ["d", 1],
            ["t", 0],
          ],
          documents: [
            ["f", 0],
            ["d", 1],
          ],
          folders: [["f", 0]],
          tasks: [["t", 0]],
        }[filter],
      );
      expect(load.entities).toHaveLength(visible.length);
    },
  );

  test("the first page carries no cursor", async () => {
    const { fetch, calls } = server(() =>
      Response.json({ items: [], limit: 50, nextCursor: null }),
    );
    await listMatterEntities({
      filter: "all",
      fetch,
      source: sourceFor(fetch),
      workspaceId: "m",
      cursor: null,
      fileFieldId: null,
    });
    const [call] = calls;
    expect(call !== "token" && call?.body).not.toHaveProperty("cursor");
  });

  test("a rejected token is replaced once, then the server's answer stands", async () => {
    const refused = server(() => new Response(null, { status: 401 }));
    const result = await listMatterEntities({
      filter: "all",
      fetch: refused.fetch,
      source: sourceFor(refused.fetch),
      workspaceId: "m",
      cursor: null,
      fileFieldId: null,
    });
    expect(result.isErr() && result.error._tag).toBe("ApiRequestError");
    expect(refused.calls).toHaveLength(3);
    expect(refused.calls[1]).toBe("token");
  });

  test("a page in a shape this build cannot read is an error", async () => {
    const { fetch } = server(() => Response.json({ items: [{ id: 7 }] }));
    const result = await listMatterEntities({
      filter: "all",
      fetch,
      source: sourceFor(fetch),
      workspaceId: "m",
      cursor: null,
      fileFieldId: null,
    });
    expect(result.isErr() && result.error._tag).toBe("ApiRequestError");
  });
});

describe("reading one entity", () => {
  test("gets the entity route and keeps what the sheet shows", async () => {
    const { fetch, calls } = server(() =>
      Response.json({
        entityId: "e1",
        kind: "document",
        name: "Lease.docx",
        currentVersionId: "v1",
        currentVersionCreatedAt: "2026-10-21T10:00:00.000Z",
        currentVersionReference: "2026/014-3",
        extractionFileFieldId: null,
        fields: [],
      }),
    );
    const result = await readEntityDetail({
      fetch,
      source: sourceFor(fetch),
      workspaceId: "m1",
      entityId: "e1",
    });
    expect(result.isOk() ? result.value : result.error._tag).toEqual({
      entityId: "e1",
      kind: "document",
      name: "Lease.docx",
      currentVersionCreatedAt: "2026-10-21T10:00:00.000Z",
      currentVersionReference: "2026/014-3",
    });
    expect(calls).toEqual([
      {
        url: "https://stella.example.com/v1/entities/m1/entity/e1",
        token: "access-0",
        body: undefined,
      },
    ]);
  });
});

describe("paging", () => {
  test("appends a page, keeping the first place of a repeated row", () => {
    expect(
      appendEntityPage([row("a", "document"), row("b", "task")], {
        items: [row("b", "task"), row("c", "folder")],
        nextCursor: null,
      }).map((entity) => entity.entityId),
    ).toEqual(["a", "b", "c"]);
  });

  test("a successful page moves the cursor and clears the last error", () => {
    const failed = {
      ...EMPTY_ENTITIES_LOAD,
      entities: [row("a", "document")],
      nextCursor: "c1",
      error: new ApiRequestError({ message: "offline" }),
    };
    expect(
      applyEntityPage(
        failed,
        Result.ok({ items: [row("b", "task")], nextCursor: null }),
        5,
      ),
    ).toEqual({
      loadedAt: 5,
      entities: [row("a", "document"), row("b", "task")],
      nextCursor: null,
      error: null,
    });
  });

  test("a failed page keeps the rows and cursor for a retry", () => {
    const loaded = {
      ...EMPTY_ENTITIES_LOAD,
      entities: [row("a", "document")],
      nextCursor: "c1",
    };
    const error = new ApiRequestError({ message: "offline" });
    expect(applyEntityPage(loaded, Result.err(error), 9)).toEqual({
      ...loaded,
      loadedAt: 9,
      error,
    });
  });
});

describe("sections", () => {
  const inFolder = (entity: MatterEntity, parentId: string): MatterEntity => ({
    ...entity,
    parentId,
  });
  const ids = (sections: ReturnType<typeof entitySections>) =>
    sections.map((section) => ({
      key: section.key,
      rows: section.data.map((tree) =>
        tree.type === "folder"
          ? `${tree.entity.entityId}@${tree.depth}${tree.open ? "+" : "-"}`
          : `${tree.entity.entityId}@${tree.depth}`,
      ),
    }));

  test("documents with folders first, then tasks, in server order; unknown kinds and empty sections left out", () => {
    const sections = entitySections(
      [
        row("d1", "document"),
        row("t1", "task"),
        row("f1", "folder"),
        row("x1", "signal"),
        row("d2", "document"),
      ],
      new Set(),
    );
    expect(ids(sections)).toEqual([
      { key: "documents", rows: ["f1@0-", "d1@0", "d2@0"] },
      { key: "tasks", rows: ["t1@0"] },
    ]);
    expect(
      entitySections([row("t1", "task")], new Set()).map(
        (section) => section.key,
      ),
    ).toEqual(["tasks"]);
  });

  test("a closed folder hides its contents; an open one lists them beneath it, folders first", () => {
    const entities = [
      row("f1", "folder"),
      inFolder(row("d1", "document"), "f1"),
      inFolder(row("f2", "folder"), "f1"),
      inFolder(row("d2", "document"), "f2"),
      row("d3", "document"),
    ];
    expect(ids(entitySections(entities, new Set()))).toEqual([
      { key: "documents", rows: ["f1@0-", "d3@0"] },
    ]);
    expect(ids(entitySections(entities, new Set(["f1"])))).toEqual([
      { key: "documents", rows: ["f1@0+", "f2@1-", "d1@1", "d3@0"] },
    ]);
    expect(ids(entitySections(entities, new Set(["f1", "f2"])))).toEqual([
      { key: "documents", rows: ["f1@0+", "f2@1+", "d2@2", "d1@1", "d3@0"] },
    ]);
  });

  test("a row whose folder is not loaded sits at the top level, and a cycle of folders lists each once", () => {
    const sections = entitySections(
      [
        inFolder(row("d1", "document"), "not-loaded"),
        inFolder(row("fa", "folder"), "fb"),
        inFolder(row("fb", "folder"), "fa"),
        inFolder(row("fc", "folder"), "fc"),
      ],
      new Set(["fa", "fb", "fc"]),
    );
    const rows = sections.flatMap((section) => section.data);
    expect(rows.map((tree) => tree.entity.entityId).toSorted()).toEqual([
      "d1",
      "fa",
      "fb",
      "fc",
    ]);
  });
});

describe("matter file actions", () => {
  test("rename and move persist through independent list reads, including a return to the root", async () => {
    let file: MatterEntity = {
      ...row("doc", "document"),
      readOnly: false,
      parentId: null,
    };
    const backend = server(({ url, body }) => {
      if (url.endsWith("/query")) {
        return Response.json({ items: [file], nextCursor: null });
      }
      if (
        !body ||
        typeof body !== "object" ||
        !("entityId" in body) ||
        body.entityId !== file.entityId
      ) {
        return new Response(null, { status: 400 });
      }
      if (
        url.endsWith("/rename") &&
        "name" in body &&
        typeof body.name === "string"
      ) {
        file = { ...file, name: body.name };
        return Response.json({ entityId: file.entityId, name: file.name });
      }
      if (
        url.endsWith("/move") &&
        "parentId" in body &&
        (body.parentId === null || typeof body.parentId === "string")
      ) {
        file = { ...file, parentId: body.parentId };
        return Response.json({});
      }
      return new Response(null, { status: 400 });
    });
    const fetch: Fetch = async (input, init) => {
      if (!input.endsWith("/query")) {
        expect(init?.method).toBe("PATCH");
      }
      return await backend.fetch(input, init);
    };
    const request = { fetch, source: sourceFor(fetch), workspaceId: "matter" };
    for (const change of [
      { type: "rename", name: "Návrh.docx" },
      { type: "move", parentId: "folder" },
      { type: "move", parentId: null },
    ] as const) {
      expect(
        (
          await changeMatterFile({ ...request, entityId: "doc", change })
        ).isOk(),
      ).toBe(true);
      const read = await listMatterEntities({
        filter: "all",
        ...request,
        cursor: null,
        fileFieldId: null,
      });
      expect(read.isOk() && read.value.items.at(0)).toMatchObject({
        name: "Návrh.docx",
        parentId: change.type === "move" ? change.parentId : null,
        readOnly: false,
      });
    }
  });
  test("folder pages retain parent paths and distinguish an unreadable page from an empty one", async () => {
    const child = { id: "child", name: "Copies", parentId: "parent" };
    const parent = { id: "parent", name: "Contracts", parentId: null };
    const { fetch } = server(({ url }) =>
      url.endsWith("/matter%201/folders?cursor=a%2Fb")
        ? Response.json({ items: [child, parent], nextCursor: null })
        : new Response(null, { status: 403 }),
    );
    const request = {
      fetch,
      source: sourceFor(fetch),
      workspaceId: "matter 1",
    };
    const read = await listFileDestinations({ ...request, cursor: "a/b" });
    expect(read.isOk() && read.value.items).toEqual([child, parent]);
    expect(folderTrail(child, new Map(), "Untitled")).toBe("…");
    expect(folderTrail(child, new Map([[parent.id, parent]]), "Untitled")).toBe(
      "Contracts",
    );
    expect(
      (await listFileDestinations({ ...request, cursor: null })).isErr(),
    ).toBe(true);
    expect(
      (
        await changeMatterFile({
          ...request,
          entityId: "doc",
          change: { type: "move", parentId: null },
        })
      ).isErr(),
    ).toBe(true);
  });
});
