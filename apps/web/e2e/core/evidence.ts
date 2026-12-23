import type {
  APIResponse,
  BrowserContext,
  Page,
  Request,
  Response,
  TestInfo,
} from "@playwright/test";
import { panic, Result } from "better-result";
import * as v from "valibot";

import {
  AUDIT_ACTION,
  AUDIT_RESOURCE_TYPE,
} from "@stll/api-contract/audit-log";

import type { ApiOk } from "../helpers/route-mock";

// Only the product's browser traffic can supply writes. Only direct test
// reads can supply readback, so a query the UI was already making never counts.
// Named captures bind the first successful write to its resource across
// reloads and peer tabs. Setup reads never choose a target for the test.
const writes = [
  ["update-skill", /^PATCH \/v1\/skills\/(?<skillId>[^/]+)$/u],
  ["create-list", /^PUT \/v1\/lists\/(?<workspaceId>[^/]+)$/u],
  [
    "propose",
    /^PUT \/v1\/docx-suggestions\/(?<workspaceId>[^/]+)\/entity\/(?<entityId>[^/]+)$/u,
  ],
  [
    "resolve-proposal",
    /^PATCH \/v1\/docx-suggestions\/(?<workspaceId>[^/]+)\/entity\/(?<entityId>[^/]+)\/suggestion\/[^/]+\/resolve$/u,
  ],
  [
    "checkpoint",
    /^POST \/v1\/desktop-edit-sessions\/(?<sessionId>[^/]+)\/checkpoint$/u,
  ],
  [
    "finalize",
    /^POST \/v1\/desktop-edit-sessions\/(?<sessionId>[^/]+)\/finalize$/u,
  ],
  ["send", /^POST \/v1\/chat$/u],
  ["rename-chat", /^PATCH \/v1\/chat\/threads\/(?<threadId>[^/]+)\/title$/u],
  ["upload", /^POST \/v1\/uploads\/(?<workspaceId>[^/]+)\/[^/]+\/finalize$/u],
  [
    "restore",
    /^POST \/v1\/entities\/(?<workspaceId>[^/]+)\/entity\/(?<entityId>[^/]+)\/versions\/[^/]+\/restore$/u,
  ],
  ["rename-file", /^PATCH \/v1\/entities\/(?<workspaceId>[^/]+)\/rename$/u],
  ["create-matter", /^PUT \/v1\/workspaces$/u],
  ["update-matter", /^POST \/v1\/workspaces\/(?<workspaceId>[^/]+)$/u],
  [
    "archive-matter",
    /^POST \/v1\/workspaces\/(?<workspaceId>[^/]+)\/archive$/u,
  ],
  [
    "unarchive-matter",
    /^POST \/v1\/workspaces\/(?<workspaceId>[^/]+)\/unarchive$/u,
  ],
  ["delete-matter", /^DELETE \/v1\/workspaces\/(?<workspaceId>[^/]+)$/u],
  ["save-template", /^POST \/v1\/templates\/(?<templateId>[^/]+)\/document$/u],
  ["create-task", /^PUT \/v1\/tasks\/(?<workspaceId>[^/]+)$/u],
  ["update-task", /^PATCH \/v1\/tasks\/(?<workspaceId>[^/]+)$/u],
  ["assign-task", /^POST \/v1\/tasks\/(?<workspaceId>[^/]+)\/assignees$/u],
  ["create-view", /^PUT \/v1\/views\/(?<workspaceId>[^/]+)$/u],
  [
    "export-report",
    /^POST \/v1\/workspaces\/(?<workspaceId>[^/]+)\/reports\/export$/u,
  ],
  ["update-org-settings", /^POST \/v1\/organization-settings$/u],
  ["apply-vat-preset", /^POST \/v1\/vat-rates\/apply-preset$/u],
  ["create-seller-profile", /^POST \/v1\/seller-profiles$/u],
  ["create-document-type", /^POST \/v1\/document-types$/u],
  ["create-style-set", /^PUT \/v1\/style-sets$/u],
  [
    "upload-letterhead",
    /^POST \/v1\/organization-settings\/document-designs\/letterheads$/u,
  ],
  [
    "create-styled-document",
    /^PUT \/v1\/entities\/(?<workspaceId>[^/]+)\/blank-document-from-style-set$/u,
  ],
  ["log-time", /^PUT \/v1\/time-entries\/(?<workspaceId>[^/]+)$/u],
  ["submit-time", /^POST \/v1\/time-entries\/me\/submissions$/u],
  ["approve-time", /^POST \/v1\/time-entries\/approve$/u],
  ["create-invoice", /^PUT \/v1\/invoices\/(?<workspaceId>[^/]+)$/u],
  ["activate", /^POST \/api\/auth\/organization\/set-active$/u],
  ["accept", /^POST \/v1\/me\/professional-use$/u],
] as const;

const reads = [
  ["skill", /^GET \/v1\/skills\/(?<skillId>[^/]+)$/u],
  ["skill-access", /^GET \/v1\/audit-logs$/u],
  ["tasks", /^GET \/v1\/tasks$/u],
  ["lists", /^GET \/v1\/lists\/(?<workspaceId>[^/]+)$/u],
  [
    "list-items",
    /^GET \/v1\/lists\/(?<workspaceId>[^/]+)\/(?<listId>[^/]+)\/items$/u,
  ],
  ["template", /^GET \/v1\/templates\/(?<templateId>[^/]+)$/u],
  [
    "versions",
    /^GET \/v1\/entities\/(?<workspaceId>[^/]+)\/entity\/(?<entityId>[^/]+)\/versions$/u,
  ],
  [
    "entity",
    /^GET \/v1\/entities\/(?<workspaceId>[^/]+)\/entity\/(?<entityId>[^/]+)$/u,
  ],
  ["tree", /^POST \/v1\/entities\/(?<workspaceId>[^/]+)\/filesystem-tree$/u],
  ["matters", /^GET \/v1\/workspaces$/u],
  ["matter", /^GET \/v1\/workspaces\/(?<workspaceId>[^/]+)$/u],
  ["search", /^POST \/v1\/search$/u],
  ["notifications", /^GET \/v1\/notifications$/u],
  ["title", /^GET \/v1\/chat\/threads\/(?<threadId>[^/]+)\/title$/u],
  ["messages", /^GET \/v1\/chat\/threads\/([^/]+)\/messages$/u],
  ["task", /^GET \/v1\/tasks\/(?<workspaceId>[^/]+)\/(?<taskId>[^/]+)$/u],
  ["calendar-tasks", /^POST \/v1\/tasks\/(?<workspaceId>[^/]+)\/calendar$/u],
  ["deadlines", /^GET \/v1\/workspaces\/(?<workspaceId>[^/]+)\/deadlines$/u],
  ["views", /^GET \/v1\/views\/(?<workspaceId>[^/]+)$/u],
  [
    "report-export",
    /^GET \/v1\/workspaces\/(?<workspaceId>[^/]+)\/reports\/(?<exportId>[^/]+)$/u,
  ],
  ["org-settings", /^GET \/v1\/organization-settings$/u],
  ["vat-rates", /^GET \/v1\/vat-rates$/u],
  ["seller-profiles", /^GET \/v1\/seller-profiles$/u],
  ["document-types", /^GET \/v1\/document-types$/u],
  ["style-sets", /^GET \/v1\/style-sets$/u],
  ["document-designs", /^GET \/v1\/organization-settings\/document-designs$/u],
  [
    "time-entry",
    /^GET \/v1\/time-entries\/(?<workspaceId>[^/]+)\/(?<timeEntryId>[^/]+)$/u,
  ],
  [
    "invoice",
    /^GET \/v1\/invoices\/(?<workspaceId>[^/]+)\/(?<invoiceId>[^/]+)$/u,
  ],
  ["acceptance", /^GET \/v1\/me\/professional-use$/u],
] as const;

type BrowserWriteKind = (typeof writes)[number][0] | "send-second-thread";

/**
 * The capability domain a write saves in, as docs/capability-coverage.md
 * names it. Sign-in state and personal acknowledgements belong to none.
 */
export const WRITE_DOMAIN = {
  "update-skill": "skills",
  "create-list": "lists",
  propose: "docx-suggestions",
  "resolve-proposal": "docx-suggestions",
  checkpoint: "entities",
  finalize: "entities",
  send: "chat",
  "send-second-thread": "chat",
  "rename-chat": "chat",
  upload: "uploads",
  restore: "entities",
  "rename-file": "entities",
  "create-matter": "matters",
  "update-matter": "matters",
  "archive-matter": "matters",
  "unarchive-matter": "matters",
  "delete-matter": "matters",
  "save-template": "templates",
  "create-task": "tasks",
  "update-task": "tasks",
  "assign-task": "tasks",
  "create-view": "views",
  "export-report": "reports",
  "update-org-settings": "organization-settings",
  "apply-vat-preset": "vat-rates",
  "create-seller-profile": "seller-profiles",
  "create-document-type": "document-types",
  "create-style-set": "style-sets",
  "upload-letterhead": "organization-settings",
  "create-styled-document": "entities",
  "log-time": "time-entries",
  "submit-time": "time-entries",
  "approve-time": "time-entries",
  "create-invoice": "invoices",
  activate: null,
  accept: null,
} as const satisfies Record<BrowserWriteKind, string | null>;

export const isBrowserWrite = (kind: string): kind is BrowserWriteKind =>
  Object.hasOwn(WRITE_DOMAIN, kind);

type IndependentRead =
  | (typeof reads)[number][0]
  | "second-thread-messages"
  | "pending-suggestions"
  | "rejected-suggestions"
  | "session"
  | "download";
type PageEvent = "navigation" | "matter-list";
type WorkflowEvidence = BrowserWriteKind | IndependentRead | PageEvent;

// Every registered sequence must end in an independent read after the last
// browser write, optionally followed by a page transition.
export type WorkflowSequence =
  | readonly [BrowserWriteKind, ...WorkflowEvidence[], IndependentRead]
  | readonly [
      BrowserWriteKind,
      ...WorkflowEvidence[],
      IndependentRead,
      PageEvent,
    ];

export const EVIDENCE_ANNOTATION = "core-evidence";
export const OVERLAPPING_READ_ANNOTATION = "core-overlapping-read";
export const MOCK_ANNOTATION = "core-mocked-response";

// A Playwright worker runs one test at a time. A test may have several
// independently authenticated API contexts, including one created inside
// the test. The auto fixture owns this subscription until teardown.
type EvidenceOwner = {
  annotations: TestInfo["annotations"];
  boundary: number;
  pending: Promise<void> | undefined;
  sessions: Map<string, { workspaceId: string; entityId: string }>;
  targets: Map<string, string>;
  uploadFields?: Set<string>;
  chatTurns: Map<string, Set<string>>;
  observe: (response: BrowserResponse) => void;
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
// or navigation. Only reads wholly inside one observation interval count.
const withinReadBoundary = async <T>(
  send: () => Promise<T>,
  classify: (
    value: T,
    owner: EvidenceOwner,
    stable: boolean,
  ) => WorkflowEvidence | undefined,
) => {
  const owner = current;
  const boundary = owner?.boundary;
  const value = await send();
  if (owner && current === owner) {
    const completedAt = owner.boundary;
    const pending = owner.pending;
    if (pending) {
      await pending;
      if (pending === owner.pending) {
        owner.pending = undefined;
      }
    }
    const kind = classify(value, owner, completedAt === boundary);
    if (kind !== undefined) {
      owner.annotations.push({
        type:
          completedAt === boundary
            ? EVIDENCE_ANNOTATION
            : OVERLAPPING_READ_ANNOTATION,
        description: kind,
      });
    }
  }
  return value;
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

const storedTeamSkill = v.object({
  id: v.string(),
  scope: v.literal("team"),
  enabled: v.literal(true),
});

const skillAccess = v.object({
  nextCursor: v.null(),
  items: v.strictTuple([
    v.object({
      action: v.literal(AUDIT_ACTION.ACCESS),
      resourceType: v.literal(AUDIT_RESOURCE_TYPE.AGENT_SKILL),
      resourceId: v.string(),
    }),
  ]),
});

const storedTasks = v.object({
  nextCursor: v.null(),
  items: v.strictTuple([v.object({ id: v.string() })]),
});

const createdUpload = v.object({
  finalizedResult: v.object({
    type: v.literal("entity_create"),
    entityId: v.pipe(v.string(), v.nonEmpty()),
  }),
});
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
  for (const [kind, pattern] of reads) {
    const match = pattern.exec(`${method} ${path}`);
    if (match && matchesTarget(owner, match.groups)) {
      if (kind === "skill") {
        const skill = v.safeParse(storedTeamSkill, value);
        return skill.success && skill.output.id === owner.targets.get("skillId")
          ? kind
          : undefined;
      }
      if (kind === "skill-access") {
        const skillId = owner.targets.get("skillId");
        const query = url.searchParams;
        const audit = v.safeParse(skillAccess, value);
        return query.size === 3 &&
          query.get("action") === AUDIT_ACTION.ACCESS &&
          query.get("resourceType") === AUDIT_RESOURCE_TYPE.AGENT_SKILL &&
          query.get("resourceId") === skillId &&
          audit.success &&
          audit.output.items[0].resourceId === skillId
          ? kind
          : undefined;
      }
      if (owner.uploadFields && kind === "tree") {
        const tree = v.safeParse(uploadedTree, value);
        if (
          !tree.success ||
          !tree.output.items.some(
            ({ entityId }) => entityId === owner.targets.get("entityId"),
          )
        ) {
          return undefined;
        }
      }
      if (owner.uploadFields && kind === "entity" && stable) {
        const stored = v.safeParse(storedFields, value);
        if (!stored.success) {
          return undefined;
        }
        owner.uploadFields = new Set(
          stored.output.fields
            .filter((field) => field.content.type === "file")
            .map((field) => field.id),
        );
        if (!owner.uploadFields.size) {
          return undefined;
        }
      }
      if (kind === "tasks" || kind === "list-items") {
        const page = v.safeParse(storedTasks, value);
        if (
          !page.success ||
          page.output.items[0].id !== owner.targets.get("taskId")
        ) {
          return undefined;
        }
      }
      if (kind === "tasks") {
        // A filtered agenda can hide a duplicate task. Require the whole
        // matter, including completed tasks and other assignees.
        const query = url.searchParams;
        return query.size === 3 &&
          query.get("matterId") === owner.targets.get("workspaceId") &&
          query.get("assignee") === "any" &&
          query.get("openOnly") === "false"
          ? kind
          : undefined;
      }
      if (kind === "list-items" && !owner.targets.has("listId")) {
        return undefined;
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
          owner.uploadFields &&
          (!file ||
            file.workspaceId !== owner.targets.get("workspaceId") ||
            !owner.uploadFields.has(file.fieldId))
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

// These routes name only the matter in the URL. Project just identifiers,
// so no task text or filenames are retained by the observer.
const entityTarget = v.object({ entityId: v.pipe(v.string(), v.nonEmpty()) });
const bodyTargets = {
  "create-task": v.object({
    listId: v.optional(v.pipe(v.string(), v.nonEmpty())),
  }),
  "update-task": v.object({ taskId: v.pipe(v.string(), v.nonEmpty()) }),
  "assign-task": v.object({ taskId: v.pipe(v.string(), v.nonEmpty()) }),
  "rename-file": entityTarget,
} as const;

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

// Keep submitted message IDs per thread in insertion order. A retried
// command isn't another user turn. Only ordinal labels leave the worker.
const observeSend = (owner: EvidenceOwner, request: BrowserWrite) => {
  const parsed = Result.try((): unknown => request.postDataJSON?.());
  if (Result.isError(parsed)) {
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

const writeTarget = (
  kind: BrowserWriteKind,
  request: BrowserWrite,
  match: RegExpExecArray,
) => {
  if (
    kind !== "create-task" &&
    kind !== "update-task" &&
    kind !== "assign-task" &&
    kind !== "rename-file"
  ) {
    return { ...match.groups };
  }
  const parsed = Result.try((): unknown => request.postDataJSON?.());
  if (Result.isError(parsed)) {
    return undefined;
  }
  const target = v.safeParse(bodyTargets[kind], parsed.value);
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

const identityKeys = {
  open: "sessionId",
  "create-matter": "id",
  "create-list": "id",
  "create-task": "entityId",
  "create-view": "id",
  "export-report": "exportId",
  "create-styled-document": "entityId",
  "log-time": "id",
  "create-invoice": "id",
} as const satisfies {
  open: keyof ApiOk<
    "v1/entities/:workspaceId/desktop-edit-sessions/open",
    "post"
  >;
  "create-matter": keyof ApiOk<"v1/workspaces", "put">;
  "create-list": keyof ApiOk<"v1/lists/:workspaceId", "put">;
  "create-task": keyof ApiOk<"v1/tasks/:workspaceId", "put">;
  "create-view": keyof ApiOk<"v1/views/:workspaceId", "put">;
  "export-report": keyof ApiOk<
    "v1/workspaces/:workspaceId/reports/export",
    "post"
  >;
  "create-styled-document": keyof ApiOk<
    "v1/entities/:workspaceId/blank-document-from-style-set",
    "put"
  >;
  "log-time": keyof ApiOk<"v1/time-entries/:workspaceId", "put">;
  "create-invoice": keyof ApiOk<"v1/invoices/:workspaceId", "put">;
};

const createdTargets = {
  "create-matter": "workspaceId",
  "create-list": "listId",
  "create-task": "taskId",
  "create-view": "viewId",
  "export-report": "exportId",
  "create-styled-document": "entityId",
  "log-time": "timeEntryId",
  "create-invoice": "invoiceId",
} as const;

const createsTarget = (kind: string): kind is keyof typeof createdTargets =>
  Object.hasOwn(createdTargets, kind);

// These answer 200 even when they refuse an entry, so the outcome counts.
const batchStatus = {
  "submit-time": "submitted",
  "approve-time": "approved",
} as const;

const movesBatch = (kind: string): kind is keyof typeof batchStatus =>
  Object.hasOwn(batchStatus, kind);

const batchOutcome = v.object({
  results: v.array(v.object({ id: v.string(), status: v.string() })),
});

const batchIdentities = async (response: BrowserResponse, status: string) => {
  const decoded = await Result.tryPromise(async () => await response.json?.());
  if (Result.isError(decoded)) {
    return undefined;
  }
  const parsed = v.safeParse(batchOutcome, decoded.value);
  return parsed.success
    ? parsed.output.results
        .filter((result) => result.status === status)
        .map(({ id }) => id)
    : undefined;
};

const responseIdentity = async (response: BrowserResponse, key: string) => {
  const decoded = await Result.tryPromise(async () => await response.json?.());
  if (Result.isError(decoded)) {
    return undefined;
  }
  const parsed = v.safeParse(
    v.object({ [key]: v.pipe(v.string(), v.nonEmpty()) }),
    decoded.value,
  );
  return parsed.success ? parsed.output[key] : undefined;
};

const uploadIdentity = async (response: BrowserResponse) => {
  const decoded = await Result.tryPromise(async () => await response.json?.());
  if (Result.isError(decoded)) {
    return undefined;
  }
  const parsed = v.safeParse(createdUpload, decoded.value);
  return parsed.success ? parsed.output.finalizedResult.entityId : undefined;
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
      owner.uploadFields = new Set();
    }
    for (const [name, id] of Object.entries(fields)) {
      owner.targets.set(name, id);
    }
    record(owner, kind);
  }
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
      const parsed = v.safeParse(entityTarget, body.value);
      if (parsed.success) {
        const { entityId } = parsed.output;
        withIdentity(
          owner,
          responseIdentity(response, identityKeys.open),
          (sessionId) => {
            owner.sessions.set(sessionId, { workspaceId, entityId });
          },
        );
      }
    }
    return "open";
  }
  for (const [kind, pattern] of writes) {
    const match = pattern.exec(key);
    if (!match) {
      continue;
    }
    // Even an unrelated write invalidates in-flight reads and needs a peer.
    owner.boundary += 1;
    if (kind === "send") {
      observeSend(owner, request);
      return kind;
    }
    const target = writeTarget(kind, request, match);
    if (target && kind === "upload") {
      withIdentity(owner, uploadIdentity(response), (entityId) => {
        bindWrite(owner, kind, { ...target, entityId });
      });
    } else if (movesBatch(kind)) {
      withIdentity(
        owner,
        batchIdentities(response, batchStatus[kind]),
        (moved) => {
          const timeEntryId = owner.targets.get("timeEntryId");
          if (timeEntryId !== undefined && moved.includes(timeEntryId)) {
            bindWrite(owner, kind, { timeEntryId });
          }
        },
      );
    } else if (target && createsTarget(kind)) {
      withIdentity(
        owner,
        responseIdentity(response, identityKeys[kind]),
        (id) => {
          bindWrite(owner, kind, { ...target, [createdTargets[kind]]: id });
        },
      );
    } else if (target) {
      inOrder(owner, () => bindWrite(owner, kind, target));
    }
    return kind;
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
  const owner: EvidenceOwner = {
    pending: undefined,
    sessions: new Map(),
    annotations: info.annotations,
    boundary: 0,
    targets: new Map<string, string>(),
    chatTurns: new Map<string, Set<string>>(),
    observe: (response) => {
      if (current === owner && observeBrowserResponse(owner, response)) {
        // Chromium has no network peer for a synthetic response (including
        // HAR replay). Check asynchronously without reordering evidence.
        checks.push(hasNetworkPeer(response));
      }
    },
  };
  current = owner;
  return {
    response: owner.observe,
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
  return async () => {
    context.off("response", workflow.response);
    page.off("response", navigation);
    await workflow.stop();
  };
};

/** Counts the product writes a second person makes in a browser of their own. */
export const watchColleague = (context: BrowserContext) => {
  const { observe } = current ?? panic("No core workflow is being observed");
  context.on("response", observe);
  return () => {
    context.off("response", observe);
  };
};
