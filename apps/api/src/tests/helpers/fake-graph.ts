/**
 * An in-memory Microsoft Graph that answers a drive item read, conditional
 * on `If-None-Match`, the item's content, a content write through an upload
 * session guarded by `If-Match`, and in a folder a read of a child by name
 * and a new file through an upload session that fails on a taken name.
 * Install its `fetch` with `withOutboundTestFetch`. Anything else it is sent fails
 * the test.
 */
import { panic } from "better-result";

/** The type an item's metadata reports, which a pull stores the file as. */
type FakeGraphFileType = { extension: string; mimeType: string };

const FAKE_GRAPH_TEXT_FILE: FakeGraphFileType = {
  extension: "txt",
  mimeType: "text/plain",
};

type FakeItem = {
  eTag: string;
  cTag: string | null;
  bytes: Uint8Array;
  fileType: FakeGraphFileType;
  /** The size the item reports; its bytes' length unless set. */
  size: number;
  /** `deleted` answers 404, `denied` answers 403. */
  state: "present" | "deleted" | "denied";
  kind: "file" | "folder";
  name: string;
  /** The folder holding the item; null when no folder was named. */
  parentId: string | null;
};

/** The drive's root folder, as Graph's path syntax names it. */
const ROOT_ID = "root";

/** An answer that replaces the item's, such as a throttling refusal. */
export type FakeGraphRefusal = { status: number; retryAfter?: string };

/** What happens to the next fragment sent to an upload session. */
export type FakeFragmentFault =
  /** The fragment is refused and not kept. */
  | { type: "refuse"; status: number; retryAfter?: string }
  /** The fragment is kept, and its answer never arrives. */
  | { type: "lose_answer" }
  /** The session has expired: Graph answers 404. */
  | { type: "expire" };

export const FAKE_GRAPH_REQUEST = {
  item: "item",
  content: "content",
  uploadSession: "upload_session",
  fragment: "fragment",
  uploadStatus: "upload_status",
  uploadCancel: "upload_cancel",
  child: "child",
  createSession: "create_session",
} as const;

type FakeGraphRequest =
  | {
      kind: typeof FAKE_GRAPH_REQUEST.item | typeof FAKE_GRAPH_REQUEST.content;
      driveId: string;
      itemId: string;
      ifNoneMatch: string | null;
      authorization: string | null;
    }
  | {
      kind: typeof FAKE_GRAPH_REQUEST.uploadSession;
      driveId: string;
      itemId: string;
      ifMatch: string | null;
      authorization: string | null;
    }
  | {
      kind: typeof FAKE_GRAPH_REQUEST.fragment;
      sessionId: string;
      contentRange: string | null;
      authorization: string | null;
    }
  | {
      kind:
        | typeof FAKE_GRAPH_REQUEST.uploadStatus
        | typeof FAKE_GRAPH_REQUEST.uploadCancel;
      sessionId: string;
      authorization: string | null;
    }
  | {
      kind: typeof FAKE_GRAPH_REQUEST.child;
      driveId: string;
      parentId: string;
      name: string;
      authorization: string | null;
    }
  | {
      kind: typeof FAKE_GRAPH_REQUEST.createSession;
      driveId: string;
      parentId: string;
      name: string;
      conflictBehavior: string | null;
      authorization: string | null;
    };

/** What a session's bytes become: an item's content, or a new file. */
type FakeUploadTarget =
  | { type: "existing"; itemId: string; ifMatch: string | null }
  | { type: "new"; parentId: string; name: string };

type FakeUploadSession = {
  driveId: string;
  target: FakeUploadTarget;
  received: Uint8Array[];
  receivedBytes: number;
};

const GRAPH_ITEM_PATH =
  /^\/v1\.0\/drives\/([^/]+)\/items\/([^/:]+?)(\/content|\/createUploadSession)?$/u;
const GRAPH_CHILD_PATH =
  /^\/v1\.0\/drives\/([^/]+)\/(?:items\/([^/:]+)|root):\/([^/:]+):(\/createUploadSession)?$/u;
const UPLOAD_PATH = /^\/upload\/([^/]+)$/u;
const CONTENT_RANGE = /^bytes (\d+)-(\d+)\/(\d+)$/u;
const DEFAULT_UPLOAD_ORIGIN = "https://contoso.sharepoint.com";
const STORED_SUFFIX = new TextEncoder().encode(" as SharePoint stores it");

const keyOf = (driveId: string, itemId: string) => `${driveId}\n${itemId}`;

/**
 * The bytes of a file whose content Graph tags `cTag`: the cTag changes only
 * with the content, so a rename keeps its bytes.
 */
export const fakeGraphBytes = (cTag: string | null) =>
  new TextEncoder().encode(`SharePoint file content ${cTag ?? "untagged"}`);

const concat = (parts: readonly Uint8Array[], length: number) => {
  const bytes = new Uint8Array(length);
  let offset = 0;
  for (const part of parts) {
    bytes.set(part, offset);
    offset += part.byteLength;
  }
  return bytes;
};

const bodyBytes = (body: RequestInit["body"]): Uint8Array =>
  body instanceof Uint8Array
    ? body
    : panic("The fake Graph takes fragment bodies as bytes");

/** The conflict behavior a session request names, if it names one. */
const conflictBehaviorOf = (body: RequestInit["body"]): string | null => {
  if (typeof body !== "string") {
    return null;
  }
  const parsed: unknown = JSON.parse(body);
  if (
    typeof parsed === "object" &&
    parsed !== null &&
    "item" in parsed &&
    typeof parsed.item === "object" &&
    parsed.item !== null &&
    "@microsoft.graph.conflictBehavior" in parsed.item
  ) {
    const behavior = parsed.item["@microsoft.graph.conflictBehavior"];
    return typeof behavior === "string" ? behavior : null;
  }
  return null;
};

const itemRequestKind = (suffix: string | undefined) => {
  switch (suffix) {
    case "/createUploadSession":
      return FAKE_GRAPH_REQUEST.uploadSession;
    case "/content":
      return FAKE_GRAPH_REQUEST.content;
    case undefined:
      return FAKE_GRAPH_REQUEST.item;
    default:
      return panic(`The fake Graph serves no item path ending ${suffix}`);
  }
};

/** Graph's If-Match answer: a tag the item no longer carries fails. */
const ifMatchFails = (ifMatch: string | null, item: FakeItem): boolean =>
  ifMatch !== null && ifMatch !== item.eTag;

export const createFakeGraph = () => {
  const items = new Map<string, FakeItem>();
  const itemRefusals = new Map<string, FakeGraphRefusal>();
  const contentRefusals = new Map<string, FakeGraphRefusal>();
  /** Items open in an editor; see `lock`. */
  const locked = new Set<string>();
  /** Items whose uploads are stored with other bytes; see `rewriteUploads`. */
  const rewritten = new Set<string>();
  let afterCommit: (() => void) | null = null;
  let beforeDownload: (() => Promise<void>) | null = null;
  const sessions = new Map<string, FakeUploadSession>();
  const fragmentFaults: FakeFragmentFault[] = [];
  let refusal: FakeGraphRefusal | null = null;
  let uploadOrigin = DEFAULT_UPLOAD_ORIGIN;
  let sessionsOpened = 0;
  let writes = 0;
  let created = 0;
  const requests: FakeGraphRequest[] = [];

  const refuse = ({ status, retryAfter }: FakeGraphRefusal) =>
    new Response(null, {
      status,
      headers: retryAfter === undefined ? {} : { "Retry-After": retryAfter },
    });

  const itemBody = (driveId: string, itemId: string, item: FakeItem) => ({
    id: itemId,
    name: item.name,
    size: item.size,
    webUrl: `https://contoso.sharepoint.com/${encodeURIComponent(item.name)}`,
    eTag: item.eTag,
    ...(item.cTag === null ? {} : { cTag: item.cTag }),
    ...(item.kind === "folder"
      ? { folder: { childCount: 0 } }
      : { file: { mimeType: item.fileType.mimeType } }),
    parentReference: {
      driveId,
      ...(item.parentId === null ? {} : { id: item.parentId }),
    },
  });

  /** The live item named `name` in the folder, with its id. */
  const childOf = (driveId: string, parentId: string, name: string) => {
    for (const [key, item] of items) {
      const [itemDriveId, itemId] = key.split("\n");
      if (
        itemDriveId === driveId &&
        item.parentId === parentId &&
        item.name === name &&
        item.state !== "deleted"
      ) {
        return { itemId: itemId ?? "", item };
      }
    }
    return null;
  };

  const sessionStatus = (session: FakeUploadSession, status: number) =>
    Response.json(
      {
        expirationDateTime: "2099-01-01T00:00:00Z",
        nextExpectedRanges: [`${session.receivedBytes}-`],
      },
      { status },
    );

  /** The commit's answer, after the action `afterNextCommit` set runs. */
  const committed = (driveId: string, itemId: string, item: FakeItem) => {
    // The answer names the write's own tags, whatever happens to the item next.
    const answered = Response.json(itemBody(driveId, itemId, item), {
      status: 201,
    });
    const then = afterCommit;
    afterCommit = null;
    then?.();
    return answered;
  };

  /**
   * The session's bytes become the item's content if the item still carries
   * the session's tag: Graph checks `If-Match` again when it commits. A new
   * file is created unless the folder came to hold one of its name.
   */
  const commit = (sessionId: string, session: FakeUploadSession) => {
    sessions.delete(sessionId);
    const { driveId, target } = session;
    const sent = concat(session.received, session.receivedBytes);
    if (target.type === "new") {
      if (childOf(driveId, target.parentId, target.name) !== null) {
        return new Response(null, { status: 409 });
      }
      writes += 1;
      created += 1;
      const itemId = `created-${created}`;
      const file: FakeItem = {
        eTag: `"{${itemId}},write-${writes}"`,
        cTag: `"c:{${itemId}},write-${writes}"`,
        bytes: sent,
        fileType: FAKE_GRAPH_TEXT_FILE,
        size: sent.byteLength,
        state: "present",
        kind: "file",
        name: target.name,
        parentId: target.parentId,
      };
      items.set(keyOf(driveId, itemId), file);
      return committed(driveId, itemId, file);
    }
    const key = keyOf(driveId, target.itemId);
    const item = items.get(key);
    if (item?.state !== "present") {
      return new Response(null, { status: 404 });
    }
    if (ifMatchFails(target.ifMatch, item)) {
      return new Response(null, { status: 412 });
    }
    writes += 1;
    const bytes = rewritten.has(key)
      ? concat(
          [sent, STORED_SUFFIX],
          sent.byteLength + STORED_SUFFIX.byteLength,
        )
      : sent;
    const written: FakeItem = {
      ...item,
      eTag: `"{${target.itemId}},write-${writes}"`,
      cTag: `"c:{${target.itemId}},write-${writes}"`,
      bytes,
      size: bytes.byteLength,
    };
    items.set(key, written);
    return committed(driveId, target.itemId, written);
  };

  const openSession = (driveId: string, target: FakeUploadTarget) => {
    sessionsOpened += 1;
    const sessionId = `session-${sessionsOpened}`;
    sessions.set(sessionId, {
      driveId,
      target,
      received: [],
      receivedBytes: 0,
    });
    return Response.json({
      uploadUrl: `${uploadOrigin}/upload/${sessionId}`,
      expirationDateTime: "2099-01-01T00:00:00Z",
      nextExpectedRanges: ["0-"],
    });
  };

  /** A request addressed by a folder and a name: a read or a new file. */
  const answerChild = (
    match: RegExpExecArray,
    method: string,
    headers: Headers,
    body: RequestInit["body"],
  ): Response => {
    const driveId = decodeURIComponent(match[1] ?? "");
    const parentId =
      match[2] === undefined ? ROOT_ID : decodeURIComponent(match[2]);
    const name = decodeURIComponent(match[3] ?? "");
    const authorization = headers.get("authorization");
    const creates = match[4] !== undefined;
    if (creates) {
      if (method !== "POST") {
        return panic("The fake Graph opens upload sessions on POST");
      }
      requests.push({
        kind: FAKE_GRAPH_REQUEST.createSession,
        driveId,
        parentId,
        name,
        conflictBehavior: conflictBehaviorOf(body),
        authorization,
      });
    } else {
      requests.push({
        kind: FAKE_GRAPH_REQUEST.child,
        driveId,
        parentId,
        name,
        authorization,
      });
    }
    if (refusal !== null) {
      return refuse(refusal);
    }
    const parentRefusal = itemRefusals.get(keyOf(driveId, parentId));
    if (parentRefusal !== undefined) {
      return refuse(parentRefusal);
    }
    const parent = items.get(keyOf(driveId, parentId));
    if (parentId !== ROOT_ID) {
      if (parent === undefined || parent.state === "deleted") {
        return new Response(null, { status: 404 });
      }
      if (parent.state === "denied") {
        return new Response(null, { status: 403 });
      }
    }
    const child = childOf(driveId, parentId, name);
    if (!creates) {
      return child === null
        ? new Response(null, { status: 404 })
        : Response.json(itemBody(driveId, child.itemId, child.item));
    }
    return child === null
      ? openSession(driveId, { type: "new", parentId, name })
      : new Response(null, { status: 409 });
  };

  const answerUpload = (
    sessionId: string,
    method: string,
    headers: Headers,
    body: RequestInit["body"],
  ): Response | "drop" => {
    const authorization = headers.get("authorization");
    const session = sessions.get(sessionId);
    if (method === "GET") {
      requests.push({
        kind: FAKE_GRAPH_REQUEST.uploadStatus,
        sessionId,
        authorization,
      });
      return session === undefined
        ? new Response(null, { status: 404 })
        : sessionStatus(session, 200);
    }
    if (method === "DELETE") {
      requests.push({
        kind: FAKE_GRAPH_REQUEST.uploadCancel,
        sessionId,
        authorization,
      });
      return new Response(null, {
        status: sessions.delete(sessionId) ? 204 : 404,
      });
    }
    const contentRange = headers.get("content-range");
    requests.push({
      kind: FAKE_GRAPH_REQUEST.fragment,
      sessionId,
      contentRange,
      authorization,
    });
    if (method !== "PUT") {
      return panic(`The fake Graph does not take ${method} on an upload`);
    }
    const fault = fragmentFaults.shift();
    if (fault?.type === "expire") {
      sessions.delete(sessionId);
    }
    if (session === undefined || fault?.type === "expire") {
      return new Response(null, { status: 404 });
    }
    if (fault?.type === "refuse") {
      return refuse(fault);
    }
    if (
      session.target.type === "existing" &&
      locked.has(keyOf(session.driveId, session.target.itemId))
    ) {
      return new Response(null, { status: 423 });
    }
    const range = CONTENT_RANGE.exec(contentRange ?? "");
    const start = Number(range?.[1]);
    const end = Number(range?.[2]);
    const total = Number(range?.[3]);
    const fragment = bodyBytes(body);
    if (range === null || fragment.byteLength !== end - start + 1) {
      return new Response(null, { status: 400 });
    }
    if (start !== session.receivedBytes) {
      return new Response(null, { status: 416 });
    }
    session.received.push(fragment.slice());
    session.receivedBytes += fragment.byteLength;
    const answered =
      session.receivedBytes === total
        ? commit(sessionId, session)
        : sessionStatus(session, 202);
    return fault?.type === "lose_answer" ? "drop" : answered;
  };

  const answerGraph = (
    url: URL,
    method: string,
    headers: Headers,
    body: RequestInit["body"],
  ): Response => {
    const child = GRAPH_CHILD_PATH.exec(url.pathname);
    if (child !== null) {
      return answerChild(child, method, headers, body);
    }
    const match = GRAPH_ITEM_PATH.exec(url.pathname);
    if (match === null) {
      return panic(`The fake Graph does not serve ${url.toString()}`);
    }
    const driveId = decodeURIComponent(match[1] ?? "");
    const itemId = decodeURIComponent(match[2] ?? "");
    const authorization = headers.get("authorization");
    const ifNoneMatch = headers.get("if-none-match");
    const ifMatch = headers.get("if-match");
    const kind = itemRequestKind(match[3]);
    if (kind === FAKE_GRAPH_REQUEST.uploadSession) {
      if (method !== "POST") {
        return panic("The fake Graph opens upload sessions on POST");
      }
      requests.push({ kind, driveId, itemId, ifMatch, authorization });
    } else {
      requests.push({ kind, driveId, itemId, ifNoneMatch, authorization });
    }
    if (refusal !== null) {
      return refuse(refusal);
    }
    const key = keyOf(driveId, itemId);
    const itemRefusal = itemRefusals.get(key);
    if (itemRefusal !== undefined) {
      return refuse(itemRefusal);
    }
    const item = items.get(key);
    if (item === undefined || item.state === "deleted") {
      return new Response(null, { status: 404 });
    }
    if (item.state === "denied") {
      return new Response(null, { status: 403 });
    }
    switch (kind) {
      case FAKE_GRAPH_REQUEST.uploadSession: {
        if (ifMatchFails(ifMatch, item)) {
          return new Response(null, { status: 412 });
        }
        if (
          locked.has(key) &&
          [...sessions.values()].some(
            (open) =>
              open.target.type === "existing" &&
              keyOf(open.driveId, open.target.itemId) === key,
          )
        ) {
          return Response.json(
            { error: { code: "nameAlreadyExists" } },
            { status: 409 },
          );
        }
        return openSession(driveId, { type: "existing", itemId, ifMatch });
      }
      case FAKE_GRAPH_REQUEST.content: {
        const contentRefusal = contentRefusals.get(key);
        return contentRefusal === undefined
          ? new Response(item.bytes)
          : refuse(contentRefusal);
      }
      case FAKE_GRAPH_REQUEST.item:
        return ifNoneMatch === item.eTag
          ? new Response(null, { status: 304 })
          : Response.json(itemBody(driveId, itemId, item));
      default:
        kind satisfies never;
        return panic("Unhandled fake Graph request");
    }
  };

  const answer = (
    url: URL,
    method: string,
    headers: Headers,
    body: RequestInit["body"],
  ): Response | "drop" => {
    if (url.hostname === "graph.microsoft.com") {
      return answerGraph(url, method, headers, body);
    }
    const upload = UPLOAD_PATH.exec(url.pathname);
    if (url.origin === uploadOrigin && upload !== null) {
      return answerUpload(upload[1] ?? "", method, headers, body);
    }
    return panic(`The fake Graph does not serve ${url.toString()}`);
  };

  const fetch: typeof globalThis.fetch = Object.assign(
    async (
      input: Parameters<typeof globalThis.fetch>[0],
      init?: RequestInit,
    ) => {
      const url = new URL(input instanceof Request ? input.url : input);
      const then = beforeDownload;
      if (
        then !== null &&
        url.hostname === "graph.microsoft.com" &&
        itemRequestKind(GRAPH_ITEM_PATH.exec(url.pathname)?.[3]) ===
          FAKE_GRAPH_REQUEST.content
      ) {
        beforeDownload = null;
        await then();
      }
      const answered = answer(
        url,
        init?.method ?? "GET",
        new Headers(init?.headers),
        init?.body,
      );
      return answered === "drop"
        ? await Promise.reject(new TypeError("The connection dropped"))
        : answered;
    },
    { preconnect: globalThis.fetch.preconnect },
  );

  const itemOf = (driveId: string, itemId: string) =>
    items.get(keyOf(driveId, itemId)) ?? panic("Put the item first");

  return {
    fetch,
    requests,
    /**
     * Puts the item in the drive, or changes it. Its bytes follow its cTag
     * unless given; it is a text file unless given another type, named
     * after its id and type unless given a name.
     */
    put: (
      driveId: string,
      itemId: string,
      {
        eTag,
        cTag,
        bytes = fakeGraphBytes(cTag),
        size = bytes.byteLength,
        fileType = FAKE_GRAPH_TEXT_FILE,
        name = `${itemId}.${fileType.extension}`,
        parentId = null,
      }: {
        eTag: string;
        cTag: string | null;
        bytes?: Uint8Array;
        size?: number;
        fileType?: FakeGraphFileType;
        name?: string;
        parentId?: string | null;
      },
    ) => {
      items.set(keyOf(driveId, itemId), {
        eTag,
        cTag,
        bytes,
        fileType,
        size,
        state: "present",
        kind: "file",
        name,
        parentId,
      });
    },
    /** Puts a folder in the drive; the root needs none. */
    putFolder: (driveId: string, folderId: string, name = folderId) => {
      items.set(keyOf(driveId, folderId), {
        eTag: `"{${folderId}},folder"`,
        cTag: null,
        bytes: new Uint8Array(),
        fileType: FAKE_GRAPH_TEXT_FILE,
        size: 0,
        state: "present",
        kind: "folder",
        name,
        parentId: ROOT_ID,
      });
    },
    /** The live file named `name` in the folder, if there is one. */
    child: (driveId: string, parentId: string, name: string) =>
      childOf(driveId, parentId, name),
    /** Every live item in the folder, with its id. */
    children: (driveId: string, parentId: string) =>
      [...items].flatMap(([key, item]) => {
        const [itemDriveId, itemId = ""] = key.split("\n");
        return itemDriveId === driveId &&
          item.parentId === parentId &&
          item.state !== "deleted"
          ? [{ itemId, item }]
          : [];
      }),
    /** Uploads committed so far. */
    writes: () => writes,
    /** The item as SharePoint holds it now. */
    item: (driveId: string, itemId: string): Readonly<FakeItem> =>
      itemOf(driveId, itemId),
    setState: (driveId: string, itemId: string, state: FakeItem["state"]) => {
      items.set(keyOf(driveId, itemId), {
        ...itemOf(driveId, itemId),
        state,
      });
    },
    /** Answers every request for one item with `next` until cleared. */
    refuseItem: (
      driveId: string,
      itemId: string,
      next: FakeGraphRefusal | null,
    ) => {
      if (next === null) {
        itemRefusals.delete(keyOf(driveId, itemId));
      } else {
        itemRefusals.set(keyOf(driveId, itemId), next);
      }
    },
    /**
     * Opens the item in an editor, or closes it. Graph still opens an upload
     * session on a locked item and answers its fragments 423; while one such
     * session is open it refuses the next with 409.
     */
    lock: (driveId: string, itemId: string, open: boolean) => {
      if (open) {
        locked.add(keyOf(driveId, itemId));
      } else {
        locked.delete(keyOf(driveId, itemId));
      }
    },
    /**
     * Stores the item's uploads with other bytes than were sent, as SharePoint
     * does with an Office file that lacks the parts it adds. The commit answer
     * carries the stored file's size and tags.
     */
    rewriteUploads: (driveId: string, itemId: string) => {
      rewritten.add(keyOf(driveId, itemId));
    },
    /** Runs once, right after the next upload commits and before its answer. */
    afterNextCommit: (action: () => void) => {
      afterCommit = action;
    },
    /** Runs once, when the next download arrives and before its answer. */
    beforeNextDownload: (action: () => Promise<void>) => {
      beforeDownload = action;
    },
    /** Upload sessions Graph still holds: neither committed nor cancelled. */
    openSessions: () => sessions.size,
    /** Answers every download of one item with `next` until cleared. */
    refuseContent: (
      driveId: string,
      itemId: string,
      next: FakeGraphRefusal | null,
    ) => {
      if (next === null) {
        contentRefusals.delete(keyOf(driveId, itemId));
      } else {
        contentRefusals.set(keyOf(driveId, itemId), next);
      }
    },
    /** Answers every request with `next` until cleared. */
    refuseAll: (next: FakeGraphRefusal | null) => {
      refusal = next;
    },
    /** The next fragments sent, in order, meet these faults. */
    failFragments: (...faults: FakeFragmentFault[]) => {
      fragmentFaults.push(...faults);
    },
    /** Upload sessions name URLs on this origin, such as a foreign host. */
    setUploadOrigin: (origin: string) => {
      uploadOrigin = origin;
    },
  };
};

export type FakeGraph = ReturnType<typeof createFakeGraph>;
