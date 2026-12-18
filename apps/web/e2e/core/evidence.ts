import type {
  APIResponse,
  Page,
  Request,
  Response,
  TestInfo,
} from "@playwright/test";
import { panic, Result } from "better-result";

// Only the product's browser traffic can supply writes. Only direct test
// reads can supply readback, so a query the UI was already making never counts.
const writes = [
  ["create-list", /^PUT \/v1\/lists\/[^/]+$/u],
  ["propose", /^PUT \/v1\/docx-suggestions\/[^/]+\/entity\/[^/]+$/u],
  [
    "resolve-proposal",
    /^PATCH \/v1\/docx-suggestions\/[^/]+\/entity\/[^/]+\/suggestion\/[^/]+\/resolve$/u,
  ],
  ["checkpoint", /^POST \/v1\/desktop-edit-sessions\/[^/]+\/checkpoint$/u],
  ["finalize", /^POST \/v1\/desktop-edit-sessions\/[^/]+\/finalize$/u],
  ["send", /^POST \/v1\/chat$/u],
  ["rename-chat", /^PATCH \/v1\/chat\/threads\/[^/]+\/title$/u],
  ["upload", /^POST \/v1\/uploads\/[^/]+\/[^/]+\/finalize$/u],
  [
    "restore",
    /^POST \/v1\/entities\/[^/]+\/entity\/[^/]+\/versions\/[^/]+\/restore$/u,
  ],
  ["rename-file", /^PATCH \/v1\/entities\/[^/]+\/rename$/u],
  ["update-matter", /^POST \/v1\/workspaces\/[^/]+$/u],
  ["save-template", /^POST \/v1\/templates\/[^/]+\/document$/u],
  ["create-task", /^PUT \/v1\/tasks\/[^/]+$/u],
  ["update-task", /^PATCH \/v1\/tasks\/[^/]+$/u],
  ["activate", /^POST \/api\/auth\/organization\/set-active$/u],
  ["accept", /^POST \/v1\/me\/professional-use$/u],
] as const;

const reads = [
  ["tasks", /^GET \/v1\/tasks$/u],
  ["lists", /^GET \/v1\/lists\/[^/]+$/u],
  ["list-items", /^GET \/v1\/lists\/[^/]+\/[^/]+\/items$/u],
  ["template", /^GET \/v1\/templates\/[^/]+$/u],
  ["versions", /^GET \/v1\/entities\/[^/]+\/entity\/[^/]+\/versions$/u],
  ["entity", /^GET \/v1\/entities\/[^/]+\/entity\/[^/]+$/u],
  ["tree", /^POST \/v1\/entities\/[^/]+\/filesystem-tree$/u],
  ["matter", /^GET \/v1\/workspaces\/[^/]+$/u],
  ["title", /^GET \/v1\/chat\/threads\/[^/]+\/title$/u],
  ["messages", /^GET \/v1\/chat\/threads\/[^/]+\/messages$/u],
  ["task", /^GET \/v1\/tasks\/[^/]+\/[^/]+$/u],
  ["acceptance", /^GET \/v1\/me\/professional-use$/u],
] as const;

export type WorkflowEvidence =
  | (typeof reads)[number][0]
  | (typeof writes)[number][0]
  | "pending-suggestions"
  | "rejected-suggestions"
  | "session"
  | "download"
  | "navigation"
  | "matter-list";

export const EVIDENCE_ANNOTATION = "core-evidence";
export const OVERLAPPING_READ_ANNOTATION = "core-overlapping-read";
export const MOCK_ANNOTATION = "core-mocked-response";

// A Playwright worker runs one test at a time. A test may have several
// independently authenticated API contexts, including one created inside
// the test. The auto fixture owns this subscription until teardown.
let current:
  { annotations: TestInfo["annotations"]; boundary: number } | undefined;

// A request already in flight can return an earlier snapshot after a write
// or navigation. Only reads wholly inside one observation interval count.
const withinReadBoundary = async <T>(
  send: () => Promise<T>,
  classify: (value: T) => WorkflowEvidence | undefined,
) => {
  const owner = current;
  const boundary = owner?.boundary;
  const value = await send();
  if (owner && current === owner) {
    const kind = classify(value);
    if (kind !== undefined) {
      owner.annotations.push({
        type:
          owner.boundary === boundary
            ? EVIDENCE_ANNOTATION
            : OVERLAPPING_READ_ANNOTATION,
        description: kind,
      });
    }
  }
  return value;
};

const record = (kind: WorkflowEvidence) => {
  current?.annotations.push({ type: EVIDENCE_ANNOTATION, description: kind });
};

const classifyRead = (
  method: "GET" | "POST",
  response: Pick<APIResponse, "url" | "ok">,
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
  if (
    method === "GET" &&
    /^\/v1\/docx-suggestions\/[^/]+\/entity\/[^/]+$/u.test(path)
  ) {
    const status = url.searchParams.get("status");
    if (status === "pending") {
      record("pending-suggestions");
    } else if (status === "rejected") {
      record("rejected-suggestions");
    }
    return;
  }
  for (const [kind, pattern] of reads) {
    if (pattern.test(`${method} ${path}`)) {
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
    await withinReadBoundary(send, ({ response }) =>
      classifyRead(method, response),
    )
  ).value;

export const readDownload = async (
  send: () => Promise<Pick<APIResponse, "body" | "ok">>,
) =>
  (
    await withinReadBoundary(
      async () => {
        const response = await send();
        return { bytes: await response.body(), ok: response.ok() };
      },
      ({ bytes, ok }) => (ok && bytes.length > 0 ? "download" : undefined),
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

const observeBrowserResponse = (response: {
  ok: () => boolean;
  request: () => RequestIdentity;
}) => {
  if (!current || !response.ok()) {
    return undefined;
  }
  const key = signature(response.request());
  for (const [kind, pattern] of writes) {
    if (pattern.test(key)) {
      current.boundary += 1;
      record(kind);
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
  const owner = { annotations: info.annotations, boundary: 0 };
  current = owner;
  const checks: Promise<boolean>[] = [];
  return {
    response: (
      response: Pick<Response, "ok" | "serverAddr"> & {
        request: () => RequestIdentity;
      },
    ) => {
      if (current === owner && observeBrowserResponse(response)) {
        // Chromium has no network peer for a synthetic response (including
        // HAR replay). Check asynchronously without reordering evidence.
        checks.push(hasNetworkPeer(response));
      }
    },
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
        record(list ? "matter-list" : "navigation");
      }
    },
    stop: async () => {
      if (current === owner) {
        current = undefined;
      }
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
