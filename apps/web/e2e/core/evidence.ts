import type {
  APIResponse,
  BrowserContext,
  Frame,
  Page,
  Request,
  Response,
  TestInfo,
} from "@playwright/test";
import { panic, Result } from "better-result";
import * as v from "valibot";

import {
  CHAT_TURN_INTENT,
  type ChatTurnIntent,
} from "@stll/api-contract/chat-turn-request";

import type { ApiOk } from "../helpers/route-mock";
import { accessArea } from "./areas/access";
import { identifier, responseId } from "./areas/area";
import type { AskKinds, ReadKinds, WriteKinds } from "./areas/area";
import { chatArea } from "./areas/chat";
import { contactsArea } from "./areas/contacts";
import { documentsArea } from "./areas/documents";
import { emailArea } from "./areas/email";
import { legalArea } from "./areas/legal";
import { mattersArea } from "./areas/matters";
import { moneyArea } from "./areas/money";
import { screenResolver } from "./screens";

// Only the product's browser traffic can supply writes. Only direct test
// reads can supply readback, so a query the UI was already making never counts.
// Named captures bind the first successful write to its resource across
// reloads and peer tabs. Setup reads never choose a target for the test.
// Each area registers its own kinds in `areas/`.
const writes = {
  ...accessArea.writes,
  ...chatArea.writes,
  ...contactsArea.writes,
  ...documentsArea.writes,
  ...emailArea.writes,
  ...legalArea.writes,
  ...mattersArea.writes,
  ...moneyArea.writes,
} as const satisfies WriteKinds;

const asks = {
  ...accessArea.asks,
  ...chatArea.asks,
  ...contactsArea.asks,
  ...documentsArea.asks,
  ...emailArea.asks,
  ...legalArea.asks,
  ...mattersArea.asks,
  ...moneyArea.asks,
} as const satisfies AskKinds;

const reads = {
  ...accessArea.reads,
  ...chatArea.reads,
  ...contactsArea.reads,
  ...documentsArea.reads,
  ...emailArea.reads,
  ...legalArea.reads,
  ...mattersArea.reads,
  ...moneyArea.reads,
} as const satisfies ReadKinds;

type RouteWriteKind = keyof typeof writes;
type AskKind = keyof typeof asks;
type RouteReadKind = keyof typeof reads;
/** A send that rewrites stored chat history, named by what it asks for. */
type ChatRewriteKind = `send-${ChatTurnIntent}`;
/** What a finalized upload stored, when it is not a new document of its own. */
type StoredUploadKind = "upload-version" | "store-folder";
type BrowserWriteKind =
  RouteWriteKind | ChatRewriteKind | "send-second-thread" | StoredUploadKind;

export const chatRewriteKind = (intent: ChatTurnIntent): ChatRewriteKind =>
  `send-${intent}`;

const chatRewrites = Object.values(CHAT_TURN_INTENT).map(chatRewriteKind);
const isChatRewrite = (kind: string): kind is ChatRewriteKind =>
  chatRewrites.some((rewrite) => rewrite === kind);

/** Every registered write, for checks that read the registry as data. */
export const WRITE_KINDS: WriteKinds = writes;

const isStoredUpload = (kind: string): kind is StoredUploadKind =>
  kind === "upload-version" || kind === "store-folder";
const isRouteWrite = (kind: string): kind is RouteWriteKind =>
  Object.hasOwn(writes, kind);
const isAsk = (kind: string): kind is AskKind => Object.hasOwn(asks, kind);
const isRouteRead = (kind: string): kind is RouteReadKind =>
  Object.hasOwn(reads, kind);

const routeWrites = Object.keys(writes).filter(isRouteWrite);
const routeAsks = Object.keys(asks).filter(isAsk);
const routeReads = Object.keys(reads).filter(isRouteRead);

export const isBrowserWrite = (kind: string): kind is BrowserWriteKind =>
  kind === "send-second-thread" ||
  isStoredUpload(kind) ||
  isChatRewrite(kind) ||
  isRouteWrite(kind);

/** The kinds that share a request with a registered one, by that kind. */
const routeWriteOf = (kind: BrowserWriteKind): RouteWriteKind => {
  if (kind === "send-second-thread" || isChatRewrite(kind)) {
    return "send";
  }
  return isStoredUpload(kind) ? "upload" : kind;
};

/** The capability domain a write saves in, or null when it has none. */
export const writeDomain = (kind: BrowserWriteKind) =>
  writes[routeWriteOf(kind)].domain;

type IndependentRead =
  | RouteReadKind
  | "second-thread-messages"
  | "pending-suggestions"
  | "rejected-suggestions"
  | "session"
  | "download";
type PageEvent = "navigation" | "matter-list";
// One `keyof`, so an area map without a kind adds no `never` to the union.
type BrowserActionKind =
  | keyof (typeof writes & typeof asks)
  | ChatRewriteKind
  | "send-second-thread"
  | StoredUploadKind;
type WorkflowEvidence = BrowserActionKind | IndependentRead | PageEvent;

// Every registered sequence must end in an independent read after the last
// browser action, optionally followed by a page transition.
export type WorkflowSequence =
  | readonly [BrowserActionKind, ...WorkflowEvidence[], IndependentRead]
  | readonly [
      BrowserActionKind,
      ...WorkflowEvidence[],
      IndependentRead,
      PageEvent,
    ];

export const EVIDENCE_ANNOTATION = "core-evidence";
export const OVERLAPPING_READ_ANNOTATION = "core-overlapping-read";
/** Names a write whose answer could not be read, so its step may be missing. */
export const UNREAD_ANSWER_ANNOTATION = "core-unread-answer";
export const MOCK_ANNOTATION = "core-mocked-response";
/** Names a screen the journey opened, never the address it was opened at. */
export const SCREEN_ANNOTATION = "core-screen";

// Each write or navigation of the browser can overlap one read; a page that
// has settled sends none.
const MAX_READ_ATTEMPTS = 5;

/** What the uploaded document must look like to an independent read. */
type UploadedDocument =
  { status: "stored"; fields: ReadonlySet<string> } | { status: "deleted" };

// A Playwright worker runs one test at a time. A test may have several
// independently authenticated API contexts, including one created inside
// the test. The auto fixture owns this subscription until teardown.
type EvidenceOwner = {
  annotations: TestInfo["annotations"];
  boundary: number;
  pending: Promise<void> | undefined;
  sessions: Map<string, { workspaceId: string; entityId: string }>;
  targets: Map<string, string>;
  uploaded: UploadedDocument | undefined;
  /** The uploads of a dropped folder's files, by upload id. */
  folderUploads: Map<string, "reserved" | "stored">;
  /** Whether every folder reservation could be read, so its files are known. */
  folderFiles: "known" | "unknown";
  chatTurns: Map<string, Set<string>>;
  chatRewriteRuns: Set<string>;
  observe: (response: BrowserResponse) => void;
  open: (url: string) => void;
};

let current: EvidenceOwner | undefined;

// Only evidence kinds leave the worker. Never annotate URLs or payloads.
const matchesTarget = (
  owner: EvidenceOwner,
  fields: Record<string, string> = {},
) =>
  Object.entries(fields).every(
    ([key, value]) =>
      !owner.targets.has(key) || owner.targets.get(key) === value,
  );

// A request already in flight can return an earlier snapshot after a write
// or navigation. Only reads wholly inside one observation interval count, so
// a registered read that overlapped is sent again and the caller gets the
// answer that counted. `classify` names registered reads only: a request it
// does not name, such as a write, is never sent twice.
const withinReadBoundary = async <T>(
  send: () => Promise<T>,
  classify: (
    value: T,
    owner: EvidenceOwner,
    stable: boolean,
  ) => WorkflowEvidence | undefined,
) => {
  const owner = current;
  for (let attempt = 1; ; attempt += 1) {
    const boundary = owner?.boundary;
    const value = await send();
    if (!owner || current !== owner) {
      return value;
    }
    const stable = owner.boundary === boundary;
    const pending = owner.pending;
    if (pending) {
      await pending;
      if (pending === owner.pending) {
        owner.pending = undefined;
      }
    }
    const kind = classify(value, owner, stable);
    if (kind === undefined) {
      return value;
    }
    owner.annotations.push({
      type: stable ? EVIDENCE_ANNOTATION : OVERLAPPING_READ_ANNOTATION,
      description: kind,
    });
    if (stable || attempt === MAX_READ_ATTEMPTS || current !== owner) {
      return value;
    }
  }
};

const record = (owner: EvidenceOwner, kind: WorkflowEvidence) => {
  owner.annotations.push({ type: EVIDENCE_ANNOTATION, description: kind });
};

// Response headers establish event order, even when a later body arrives
// first. Project the identifier immediately and apply it in that order.
const inOrder = (owner: EvidenceOwner, apply: () => void) => {
  if (owner.pending) {
    owner.pending = owner.pending.then(apply);
  } else {
    apply();
  }
};

const withIdentity = <T extends string | readonly string[]>(
  owner: EvidenceOwner,
  identity: Promise<T | undefined>,
  bind: (id: T) => void,
) => {
  owner.pending = Promise.all([owner.pending, identity]).then(([, id]) => {
    if (id !== undefined && id.length > 0) {
      bind(id);
    }
    return undefined;
  });
};

// One request finalizes a new document, a new version and each file of a
// dropped folder. Only its reply and the folder's reservation tell them apart.
const storedUpload = v.pipe(
  v.object({
    finalizedResult: v.object({
      type: v.picklist(["entity_create", "entity_version"]),
      entityId: identifier,
    }),
  }),
  v.transform(
    ({ finalizedResult: { type, entityId } }) => [type, entityId] as const,
  ),
);
// A drop of one document without a folder is reserved the same way. It keeps
// nothing here, so storing it counts as `upload`.
const reservedUploads = v.pipe(
  v.object({
    directories: v.array(v.unknown()),
    files: v.pipe(v.array(v.object({ uploadId: identifier })), v.nonEmpty()),
  }),
  v.transform(({ directories, files }) =>
    directories.length === 0 && files.length === 1
      ? []
      : files.map(({ uploadId }) => uploadId),
  ),
);
const uploadedTree = v.object({
  items: v.array(v.object({ entityId: v.string() })),
});
const storedFields = v.object({
  fields: v.array(
    v.object({ id: v.string(), content: v.object({ type: v.string() }) }),
  ),
});

const classifyRead = (
  method: "GET" | "POST",
  {
    response,
    value,
  }: { response: Pick<APIResponse, "url" | "ok">; value: unknown },
  owner: EvidenceOwner,
  stable: boolean,
) => {
  if (!response.ok()) {
    return undefined;
  }
  const url = new URL(response.url());
  const path = url.pathname.replace(/\/$/u, "");
  if (
    method === "GET" &&
    path === "/api/auth/get-session" &&
    url.searchParams.get("disableCookieCache") === "true"
  ) {
    return "session";
  }
  const suggestions =
    /^\/v1\/docx-suggestions\/(?<workspaceId>[^/]+)\/entity\/(?<entityId>[^/]+)$/u.exec(
      path,
    );
  if (
    method === "GET" &&
    suggestions &&
    matchesTarget(owner, suggestions.groups)
  ) {
    const status = url.searchParams.get("status");
    if (status === "pending") {
      return "pending-suggestions";
    }
    return status === "rejected" ? "rejected-suggestions" : undefined;
  }
  for (const kind of routeReads) {
    const read: ReadKinds[string] = reads[kind];
    const match = read.pattern.exec(`${method} ${path}`);
    if (match && matchesTarget(owner, match.groups)) {
      if (
        read.accepts?.({
          value,
          query: url.searchParams,
          targets: owner.targets,
        }) === false
      ) {
        return undefined;
      }
      if (owner.uploaded && kind === "tree") {
        const tree = v.safeParse(uploadedTree, value);
        if (!tree.success) {
          return undefined;
        }
        const listed = tree.output.items.some(
          ({ entityId }) => entityId === owner.targets.get("entityId"),
        );
        if (listed !== (owner.uploaded.status === "stored")) {
          return undefined;
        }
      }
      if (owner.uploaded?.status === "stored" && kind === "entity" && stable) {
        const stored = v.safeParse(storedFields, value);
        if (!stored.success) {
          return undefined;
        }
        const fields = new Set(
          stored.output.fields
            .filter((field) => field.content.type === "file")
            .map((field) => field.id),
        );
        owner.uploaded = { status: "stored", fields };
        if (!fields.size) {
          return undefined;
        }
      }
      if (kind === "messages") {
        const id = match.at(1);
        if (!id || !owner.chatTurns.has(id)) {
          return undefined;
        }
        const [first, second] = owner.chatTurns.keys();
        if (id === first) {
          return "messages";
        }
        return id === second ? "second-thread-messages" : undefined;
      }
      return kind;
    }
  }
  return undefined;
};

export const observeRead = async <T>(
  method: "GET" | "POST",
  send: () => Promise<{ response: Pick<APIResponse, "ok" | "url">; value: T }>,
) =>
  (
    await withinReadBoundary(send, (result, owner, stable) =>
      classifyRead(method, result, owner, stable),
    )
  ).value;

export const readDownload = async (
  send: () => Promise<Pick<APIResponse, "body" | "ok">>,
  file?: { workspaceId: string; fieldId: string },
) =>
  (
    await withinReadBoundary(
      async () => {
        const response = await send();
        return { bytes: await response.body(), ok: response.ok() };
      },
      ({ bytes, ok }, owner) => {
        if (
          owner.uploaded &&
          (owner.uploaded.status === "deleted" ||
            !file ||
            file.workspaceId !== owner.targets.get("workspaceId") ||
            !owner.uploaded.fields.has(file.fieldId))
        ) {
          return undefined;
        }
        return ok && bytes.length > 0 ? "download" : undefined;
      },
    )
  ).bytes;

type RequestIdentity = Pick<Request, "method" | "url">;

const signature = (request: RequestIdentity) =>
  `${request.method()} ${new URL(request.url()).pathname.replace(/\/$/u, "")}`;

export const observeFulfillment = (request: RequestIdentity | undefined) => {
  if (!current) {
    return;
  }
  // This provider proposes a title. The PATCH that saves it and the
  // independent GET of the stored title must still reach the API.
  if (
    request &&
    /^POST \/v1\/chat\/threads\/[^/]+\/title\/suggest$/u.test(
      signature(request),
    )
  ) {
    return;
  }
  current.annotations.push({ type: MOCK_ANNOTATION });
};

type BrowserWrite = RequestIdentity & Partial<Pick<Request, "postDataJSON">>;

const chatSend = v.object({
  forwardedProps: v.object({
    threadId: v.pipe(v.string(), v.nonEmpty()),
    message: v.object({
      role: v.literal("user"),
      id: v.pipe(v.string(), v.nonEmpty()),
    }),
  }),
});

const chatRewrite = v.object({
  forwardedProps: v.object({
    threadId: identifier,
    runId: identifier,
    turnIntent: v.picklist(Object.values(CHAT_TURN_INTENT)),
  }),
});

// A rewrite adds no user turn: it counts under its own kind, once per run,
// and only in the conversation the journey opened first.
const observeRewrite = (
  owner: EvidenceOwner,
  {
    forwardedProps: { runId, threadId, turnIntent },
  }: v.InferOutput<typeof chatRewrite>,
) => {
  const [first] = owner.chatTurns.keys();
  if (threadId !== first || owner.chatRewriteRuns.has(runId)) {
    return;
  }
  owner.chatRewriteRuns.add(runId);
  inOrder(owner, () => record(owner, chatRewriteKind(turnIntent)));
};

// Keep submitted message IDs per thread in insertion order. A retried
// command isn't another user turn. Only ordinal labels leave the worker.
const observeSend = (owner: EvidenceOwner, request: BrowserWrite) => {
  const parsed = Result.try((): unknown => request.postDataJSON?.());
  if (Result.isError(parsed)) {
    return;
  }
  const rewrite = v.safeParse(chatRewrite, parsed.value);
  if (rewrite.success) {
    observeRewrite(owner, rewrite.output);
    return;
  }
  const sent = v.safeParse(chatSend, parsed.value);
  if (!sent.success) {
    return;
  }
  const { threadId, message } = sent.output.forwardedProps;
  const turns = owner.chatTurns.get(threadId) ?? new Set<string>();
  if (turns.has(message.id)) {
    return;
  }
  turns.add(message.id);
  owner.chatTurns.set(threadId, turns);
  const [first, second] = owner.chatTurns.keys();
  if (threadId === first) {
    inOrder(owner, () => record(owner, "send"));
  } else if (threadId === second) {
    inOrder(owner, () => record(owner, "send-second-thread"));
  }
};

// Some routes name only the matter in the URL. Project just identifiers, so
// no task text or filenames are retained by the observer.
const writeTarget = (
  body: WriteKinds[string]["body"],
  request: BrowserWrite,
  match: RegExpExecArray,
) => {
  if (!body) {
    return { ...match.groups };
  }
  const parsed = Result.try((): unknown => request.postDataJSON?.());
  if (Result.isError(parsed)) {
    return undefined;
  }
  const target = v.safeParse(body, parsed.value);
  if (!target.success) {
    return undefined;
  }
  const fields = { ...match.groups };
  for (const [name, id] of Object.entries(target.output)) {
    if (id !== undefined) {
      fields[name] = id;
    }
  }
  return fields;
};

type BrowserResponse = Pick<Response, "ok" | "serverAddr"> & {
  request: () => BrowserWrite;
  json?: () => Promise<unknown>;
};

const openedEntity = v.object({ entityId: identifier });
const openedSession = responseId(
  "sessionId" satisfies keyof ApiOk<
    "v1/entities/:workspaceId/desktop-edit-sessions/open",
    "post"
  >,
);

const batchOutcome = v.object({
  results: v.array(v.object({ id: v.string(), status: v.string() })),
});

type WriteAnswer = {
  owner: EvidenceOwner;
  kind: BrowserWriteKind | "open";
  response: BrowserResponse;
};

// The browser drops a body once its page navigates. The write then counts for
// nothing, and the note says why its step is missing.
const readAnswer = async ({ owner, kind, response }: WriteAnswer) => {
  const decoded = await Result.tryPromise(async () => await response.json?.());
  if (Result.isError(decoded)) {
    owner.annotations.push({
      type: UNREAD_ANSWER_ANNOTATION,
      description: kind,
    });
    return undefined;
  }
  return decoded.value;
};

const batchIdentities = async (answer: WriteAnswer, status: string) => {
  const parsed = v.safeParse(batchOutcome, await readAnswer(answer));
  return parsed.success
    ? parsed.output.results
        .filter((result) => result.status === status)
        .map(({ id }) => id)
    : undefined;
};

const responseIdentity = async <T>(
  answer: WriteAnswer,
  id: v.GenericSchema<unknown, T>,
) => {
  const parsed = v.safeParse(id, await readAnswer(answer));
  return parsed.success ? parsed.output : undefined;
};

const bindWrite = (
  owner: EvidenceOwner,
  kind: BrowserWriteKind,
  target: Record<string, string>,
) => {
  const needsSession = kind === "checkpoint" || kind === "finalize";
  const sessionId = target["sessionId"];
  const edited = sessionId ? owner.sessions.get(sessionId) : undefined;
  if (needsSession && !edited) {
    return;
  }
  const fields = edited ? { ...target, ...edited } : target;
  if (
    kind === "create-task" &&
    owner.targets.has("listId") &&
    !target["listId"]
  ) {
    return;
  }
  if (matchesTarget(owner, fields)) {
    if (kind === "upload") {
      owner.uploaded = { status: "stored", fields: new Set() };
    } else if (kind === "delete-file" && owner.folderUploads.size === 0) {
      // Of a dropped folder's files, one can go while the others stay.
      owner.uploaded = { status: "deleted" };
    }
    for (const [name, id] of Object.entries(fields)) {
      owner.targets.set(name, id);
    }
    record(owner, kind);
  }
};

type BindUploadOptions = {
  owner: EvidenceOwner;
  target: Record<string, string>;
  uploadId: string | undefined;
  stored: v.InferOutput<typeof storedUpload>;
};

const bindUpload = ({
  owner,
  target,
  uploadId,
  stored: [type, entityId],
}: BindUploadOptions) => {
  if (type === "entity_version") {
    bindWrite(owner, "upload-version", { ...target, entityId });
    return;
  }
  if (!matchesTarget(owner, target)) {
    return;
  }
  // A folder counts once every file it reserved is stored. None of its files
  // becomes the target: the next write names the one the person works on.
  const inFolder =
    uploadId === undefined ? undefined : owner.folderUploads.get(uploadId);
  if (uploadId !== undefined && inFolder !== undefined) {
    owner.folderUploads.set(uploadId, "stored");
    if (
      inFolder === "reserved" &&
      [...owner.folderUploads.values()].every((state) => state === "stored")
    ) {
      record(owner, "store-folder");
    }
    return;
  }
  // After an unreadable reservation this file may belong to its folder.
  if (owner.folderFiles === "known") {
    bindWrite(owner, "upload", { ...target, entityId });
  }
};

const bindFolder = (
  owner: EvidenceOwner,
  target: Record<string, string>,
  uploadIds: readonly string[] | undefined,
) => {
  if (!matchesTarget(owner, target)) {
    return;
  }
  if (uploadIds === undefined) {
    owner.folderFiles = "unknown";
    return;
  }
  if (uploadIds.length === 0) {
    return;
  }
  for (const uploadId of uploadIds) {
    owner.folderUploads.set(uploadId, "reserved");
  }
  bindWrite(owner, "upload-folder", target);
};

const observeBrowserResponse = (
  owner: EvidenceOwner,
  response: BrowserResponse,
) => {
  if (!response.ok()) {
    return undefined;
  }
  const request = response.request();
  const key = signature(request);
  const workspaceId =
    /^POST \/v1\/entities\/([^/]+)\/desktop-edit-sessions\/open$/u
      .exec(key)
      ?.at(1);
  if (workspaceId) {
    owner.boundary += 1;
    const body = Result.try((): unknown => request.postDataJSON?.());
    if (Result.isOk(body)) {
      const parsed = v.safeParse(openedEntity, body.value);
      if (parsed.success) {
        const { entityId } = parsed.output;
        withIdentity(
          owner,
          responseIdentity({ owner, kind: "open", response }, openedSession),
          (sessionId) => {
            owner.sessions.set(sessionId, { workspaceId, entityId });
          },
        );
      }
    }
    return "open";
  }
  for (const kind of routeWrites) {
    const write: WriteKinds[string] = writes[kind];
    const match = write.pattern.exec(key);
    if (!match) {
      continue;
    }
    // Even an unrelated write invalidates in-flight reads and needs a peer.
    owner.boundary += 1;
    if (kind === "send") {
      observeSend(owner, request);
      return kind;
    }
    const { creates, moves } = write;
    const target = writeTarget(write.body, request, match);
    if (!target) {
      return kind;
    }
    const answer = { owner, kind, response };
    if (kind === "upload") {
      const uploadId = match.at(2);
      withIdentity(owner, responseIdentity(answer, storedUpload), (stored) =>
        bindUpload({ owner, target, uploadId, stored }),
      );
    } else if (kind === "upload-folder") {
      owner.pending = Promise.all([
        owner.pending,
        responseIdentity(answer, reservedUploads),
      ]).then(([, uploadIds]) => bindFolder(owner, target, uploadIds));
    } else if (moves) {
      withIdentity(owner, batchIdentities(answer, moves.status), (moved) => {
        const id = owner.targets.get(moves.target);
        if (id !== undefined && moved.includes(id)) {
          bindWrite(owner, kind, { ...target, [moves.target]: id });
        }
      });
    } else if (creates) {
      withIdentity(owner, responseIdentity(answer, creates.id), (id) => {
        bindWrite(owner, kind, { ...target, [creates.target]: id });
      });
    } else {
      inOrder(owner, () => bindWrite(owner, kind, target));
    }
    return kind;
  }
  for (const kind of routeAsks) {
    const ask: AskKinds[string] = asks[kind];
    const asked = ask.pattern.exec(key);
    if (asked) {
      owner.boundary += 1;
      inOrder(owner, () => {
        if (!matchesTarget(owner, asked.groups)) {
          return;
        }
        if (ask.releases !== undefined) {
          owner.targets.delete(ask.releases);
        }
        record(owner, kind);
      });
      return kind;
    }
  }
  return undefined;
};

const hasNetworkPeer = async (response: Pick<Response, "serverAddr">) => {
  const address = await Result.tryPromise(
    async () => await response.serverAddr(),
  );
  return Result.isOk(address) && address.value !== null;
};

export const startWorkflow = (info: Pick<TestInfo, "tags" | "annotations">) => {
  if (!info.tags.some((tag) => tag.startsWith("@core-"))) {
    return undefined;
  }
  if (current) {
    return panic("Overlapping core workflow observers");
  }
  const checks: Promise<boolean>[] = [];
  const screenAt = screenResolver();
  const screens = new Set<string>();
  const owner: EvidenceOwner = {
    pending: undefined,
    uploaded: undefined,
    sessions: new Map(),
    annotations: info.annotations,
    boundary: 0,
    targets: new Map<string, string>(),
    folderUploads: new Map(),
    folderFiles: "known",
    chatTurns: new Map<string, Set<string>>(),
    chatRewriteRuns: new Set<string>(),
    observe: (response) => {
      if (current === owner && observeBrowserResponse(owner, response)) {
        // Chromium has no network peer for a synthetic response (including
        // HAR replay). Check asynchronously without reordering evidence.
        checks.push(hasNetworkPeer(response));
      }
    },
    open: (url) => {
      if (current !== owner || !/^https?:/u.test(url)) {
        return;
      }
      const screen = screenAt(new URL(url).pathname);
      if (screen !== undefined && !screens.has(screen)) {
        screens.add(screen);
        info.annotations.push({ type: SCREEN_ANNOTATION, description: screen });
      }
    },
  };
  current = owner;
  return {
    response: owner.observe,
    open: owner.open,
    navigation: (response: Pick<Response, "ok" | "url">) => {
      if (
        current === owner &&
        response.ok() &&
        /^https?:/u.test(response.url())
      ) {
        // Leaving a test matter for the matters list is also a cleanup step.
        const list = /^\/workspaces\/?$/u.test(
          new URL(response.url()).pathname,
        );
        owner.boundary += 1;
        inOrder(owner, () =>
          record(owner, list ? "matter-list" : "navigation"),
        );
      }
    },
    stop: async () => {
      if (current === owner) {
        current = undefined;
      }
      await owner.pending;
      if ((await Promise.all(checks)).includes(false)) {
        info.annotations.push({ type: MOCK_ANNOTATION });
      }
    },
  };
};

/** Follows the address bar of every tab, including moves without a reload. */
const watchScreens = (context: BrowserContext, open: (url: string) => void) => {
  const watched = new Map<Page, (frame: Frame) => void>();
  const watch = (page: Page) => {
    const moved = (frame: Frame) => {
      if (frame === page.mainFrame()) {
        open(frame.url());
      }
    };
    watched.set(page, moved);
    page.on("framenavigated", moved);
  };
  for (const page of context.pages()) {
    watch(page);
  }
  context.on("page", watch);
  return () => {
    context.off("page", watch);
    for (const [page, moved] of watched) {
      page.off("framenavigated", moved);
    }
  };
};

export const watchWorkflow = (page: Page, info: TestInfo) => {
  const workflow = startWorkflow(info);
  if (!workflow) {
    return undefined;
  }
  const context = page.context();
  // A reload and a hard goto both reconstruct the page. SPA transitions,
  // the peer tab in the visibility journey and teardown's blank page do not.
  const navigation = (response: Response) => {
    if (
      response.request().isNavigationRequest() &&
      response.frame() === page.mainFrame()
    ) {
      workflow.navigation(response);
    }
  };
  context.on("response", workflow.response);
  page.on("response", navigation);
  const stopScreens = watchScreens(context, workflow.open);
  return async () => {
    context.off("response", workflow.response);
    page.off("response", navigation);
    stopScreens();
    await workflow.stop();
  };
};

/** Counts what a second person writes and opens in a browser of their own. */
export const watchColleague = (context: BrowserContext) => {
  const { observe, open } =
    current ?? panic("No core workflow is being observed");
  context.on("response", observe);
  const stopScreens = watchScreens(context, open);
  return () => {
    context.off("response", observe);
    stopScreens();
  };
};
