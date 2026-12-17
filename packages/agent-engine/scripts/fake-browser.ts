import { panic } from "better-result";
import * as v from "valibot";

import {
  BROWSER_CONTROL_CONTENT_TRUST,
  BROWSER_CONTROL_ERROR_CODE,
  BROWSER_CONTROL_PROTOCOL_VERSION,
  BROWSER_CONTROL_TARGET_METADATA,
  BROWSER_EXTENSION_MESSAGE_SOURCE,
  type BrowserControlCommand,
  type BrowserControlErrorCode,
  type BrowserControlResult,
  parseBrowserDesktopRequest,
} from "@stll/api-contract/browser-control";

import {
  encodeNativeMessage,
  nativeMessageReader,
} from "../src/sidecar/browser/native-host";
import { browserOperation } from "../src/sidecar/browser/turn-deadline";

/**
 * The pieces of the local browser canary that stand in for the outside
 * world: a fixture library site, Chrome with the stella extension (behind
 * the real native host), and an agent that searches the site, opens a
 * result and cites it. Nothing here reaches a model provider or the
 * internet.
 *
 * The library's pages hold canary strings in their text. The agent reads
 * them, as it reads any page, but never repeats them: any canary byte that
 * reaches stella's servers left the computer through the transport.
 */

export const FIXTURE_CANARIES = [
  "CANARY-7f3a-holding-text",
  "CANARY-9b21-party-name",
] as const;

const DECISION = {
  path: "/doc/12-c-345-2024",
  title: "Decision 12 C 345/2024",
} as const;

const FIXTURE_QUERY = "notice period";

const fixturePageSchema = v.object({
  title: v.string(),
  text: v.string(),
  elements: v.array(
    v.object({
      role: v.picklist(["searchbox", "textbox", "button", "link"]),
      name: v.string(),
      href: v.optional(v.string()),
    }),
  ),
  signIn: v.optional(v.literal(true)),
});

type FixturePage = v.InferOutput<typeof fixturePageSchema>;

/** The library's pages, by path and query; `null` when there is none. */
const fixturePage = (url: URL): FixturePage | null => {
  switch (url.pathname) {
    case "/":
      return {
        title: "Fixture library",
        text: "Search the fixture library.",
        elements: [
          { role: "searchbox", name: "Search" },
          { role: "button", name: "Search" },
        ],
      };
    case "/search": {
      const query = url.searchParams.get("q") ?? "";
      return {
        title: `Results for ${query}`,
        text: "Two decisions match.",
        elements: [
          { role: "link", name: DECISION.title, href: DECISION.path },
          {
            role: "link",
            name: "Decision 7 T 89/2023",
            href: "/doc/7-t-89-2023",
          },
        ],
      };
    }
    case DECISION.path:
      return {
        title: DECISION.title,
        text: `The notice period runs from delivery, not from dispatch. ${FIXTURE_CANARIES[0]} The claimant, ${FIXTURE_CANARIES[1]}, lost the appeal.`,
        elements: [
          { role: "link", name: "Back to results", href: "/" },
          { role: "textbox", name: "Note" },
        ],
      };
    case "/account":
      return { title: "Sign in", text: "", elements: [], signIn: true };
    default:
      return null;
  }
};

/** The library site, serving each page's model as JSON. */
export const startFixtureLibrary = () => {
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch: (request) => {
      const page = fixturePage(new URL(request.url));
      return page === null
        ? new Response(null, { status: 404 })
        : Response.json(page);
    },
  });
  const origin = `http://127.0.0.1:${String(server.port)}`;
  return {
    origin,
    stop: async () => {
      await server.stop(true);
    },
  };
};

const ABSENT = { type: BROWSER_CONTROL_TARGET_METADATA.absent } as const;
const TAB_ID = 41;

const errorResult = (
  code: BrowserControlErrorCode,
  message: string,
): BrowserControlResult => ({
  code,
  message,
  protocolVersion: BROWSER_CONTROL_PROTOCOL_VERSION,
  status: "error",
});

/**
 * Chrome with the stella extension, as far as the native host can tell:
 * frames in on the host's standard input, frames out of its output. It
 * keeps one tab, reads pages from the fixture library and holds commands
 * to the page they name, as the extension does.
 */
export const startFakeExtension = ({
  hostCommand,
}: {
  /** How Chrome starts the native host. */
  hostCommand: readonly string[];
}) => {
  const host = Bun.spawn([...hostCommand], {
    stdin: "pipe",
    stdout: "pipe",
    stderr: "ignore",
  });
  const tab: {
    url: string | null;
    page: FixturePage | null;
    revision: string;
    typed: Map<string, string>;
  } = { url: null, page: null, revision: "", typed: new Map() };
  const commands: BrowserControlCommand[] = [];
  /** Settles once stella desktop's hello came through the host. */
  const connected = Promise.withResolvers<null>();

  const refOf = (index: number) => `e:0:${String(index)}`;

  const snapshot = (): BrowserControlResult => {
    const { page, url } = tab;
    if (page === null || url === null) {
      return errorResult(
        BROWSER_CONTROL_ERROR_CODE.noControlledTab,
        "No tab is open.",
      );
    }
    if (page.signIn === true) {
      return errorResult(
        BROWSER_CONTROL_ERROR_CODE.needsMember,
        "This page asks for a sign-in.",
      );
    }
    tab.revision = crypto.randomUUID();
    const numbers = { controls: 0, links: 0 };
    return {
      protocolVersion: BROWSER_CONTROL_PROTOCOL_VERSION,
      snapshot: {
        contentTrust: BROWSER_CONTROL_CONTENT_TRUST.untrustedWebContent,
        elements: page.elements.map((element, index) => {
          const isLink = element.href !== undefined;
          if (isLink) {
            numbers.links += 1;
          } else {
            numbers.controls += 1;
          }
          return {
            context: ABSENT,
            href:
              element.href === undefined
                ? ABSENT
                : {
                    type: BROWSER_CONTROL_TARGET_METADATA.present,
                    value: new URL(element.href, url).href,
                  },
            id: isLink
              ? `L${String(numbers.links)}`
              : `E${String(numbers.controls)}`,
            name: element.name,
            ref: refOf(index),
            role: element.role,
          };
        }),
        elementsLeftOut: false,
        facts: { meta: [] },
        revision: tab.revision,
        tabId: TAB_ID,
        tabs: [],
        text: page.text,
        title: page.title,
        url,
        // One window holds the whole fixture page.
        window: { cursor: "r1.fixture", fromPercent: 0, toPercent: 100 },
      },
      status: "success",
    };
  };

  const navigate = async (url: string): Promise<BrowserControlResult> => {
    const response = await fetch(url, { signal: AbortSignal.timeout(5000) });
    const page = v.parse(fixturePageSchema, await response.json());
    tab.url = url;
    tab.page = page;
    tab.typed = new Map();
    return snapshot();
  };

  const run = async (
    command: BrowserControlCommand,
  ): Promise<BrowserControlResult> => {
    commands.push(command);
    switch (command.action) {
      case "open":
        return await navigate(command.url);
      case "snapshot":
        return snapshot();
      case "click":
      case "fill": {
        if (
          command.page.revision !== tab.revision ||
          command.page.url !== tab.url
        ) {
          return errorResult(
            BROWSER_CONTROL_ERROR_CODE.staleSnapshot,
            "The page changed.",
          );
        }
        const index = Number(command.target.ref.split(":").at(2));
        const element = tab.page?.elements.at(index);
        if (element === undefined) {
          return errorResult(
            BROWSER_CONTROL_ERROR_CODE.elementNotFound,
            "No such element.",
          );
        }
        if (command.action === "fill") {
          tab.typed.set(command.target.ref, command.value);
          return snapshot();
        }
        if (element.href !== undefined) {
          return await navigate(new URL(element.href, tab.url).href);
        }
        const query = [...tab.typed.values()].at(0) ?? "";
        return await navigate(
          new URL(`/search?q=${encodeURIComponent(query)}`, tab.url).href,
        );
      }
      case "find":
      case "go-back":
      case "press-key":
      case "select":
      case "switch-tab":
        return errorResult(
          BROWSER_CONTROL_ERROR_CODE.executionFailed,
          "Not in the fixture.",
        );
      default:
        command satisfies never;
        return panic("Unhandled browser command");
    }
  };

  const send = (message: unknown) => {
    const frame = encodeNativeMessage(JSON.stringify(message));
    if (frame !== null) {
      Promise.resolve(host.stdin.write(frame)).catch(() => undefined);
    }
  };

  const read = nativeMessageReader((json) => {
    const request = parseBrowserDesktopRequest(JSON.parse(json));
    if (request === null) {
      return;
    }
    switch (request.type) {
      case "hello":
        send({
          protocolVersion: BROWSER_CONTROL_PROTOCOL_VERSION,
          source: BROWSER_EXTENSION_MESSAGE_SOURCE.extension,
          type: "hello",
        });
        connected.resolve(null);
        return;
      case "command":
        run(request.command)
          .then((result) => {
            send({
              protocolVersion: BROWSER_CONTROL_PROTOCOL_VERSION,
              requestId: request.requestId,
              result,
              source: BROWSER_EXTENSION_MESSAGE_SOURCE.extension,
              type: "command-result",
            });
            return undefined;
          })
          .catch(() => undefined);
        return;
      case "cancel":
        return;
      default:
        request satisfies never;
        panic("Unhandled desktop request");
    }
  });
  const pumped = (async () => {
    for await (const chunk of host.stdout) {
      read(chunk);
    }
  })();

  return {
    commands,
    connected: connected.promise,
    stop: async () => {
      await host.stdin.end();
      host.kill();
      await host.exited;
      await pumped;
    },
  };
};

type McpEndpoint = { url: string; token: string };

export const mcpCall = async ({
  endpoint,
  id,
  method,
  params,
  deadlineFile = process.env["FAKE_BROWSER_DEADLINE_FILE"],
}: {
  endpoint: McpEndpoint;
  id: number;
  method: string;
  params: object;
  deadlineFile?: string;
}): Promise<unknown> => {
  const tool =
    "name" in params && typeof params.name === "string" ? params.name : method;
  const budget =
    deadlineFile === undefined || deadlineFile === ""
      ? null
      : browserOperation(deadlineFile, `MCP ${tool}`);
  try {
    const response = await fetch(endpoint.url, {
      method: "POST",
      headers: {
        accept: "application/json, text/event-stream",
        authorization: `Bearer ${endpoint.token}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({ id, jsonrpc: "2.0", method, params }),
      // A first open starts the stella browser, which takes a while on a busy runner.
      signal: budget?.signal ?? AbortSignal.timeout(60_000),
    });
    const body: unknown = await response.json();
    return typeof body === "object" && body !== null
      ? Reflect.get(body, "result")
      : undefined;
  } finally {
    budget?.dispose();
  }
};

const toolResultSchema = v.object({
  content: v.array(v.object({ type: v.literal("text"), text: v.string() })),
  isError: v.optional(v.boolean()),
});

const pageSchema = v.object({
  url: v.string(),
  title: v.string(),
  text: v.string(),
  elements: v.array(
    v.object({
      ref: v.string(),
      role: v.string(),
      name: v.string(),
      href: v.optional(v.string()),
    }),
  ),
});

/** One MCP tool call the agent made, as a harness reports it. */
type FakeAgentStep = {
  id: string;
  server: string;
  tool: string;
  arguments: Record<string, unknown>;
  text: string;
  isError: boolean;
};

/**
 * The agent's turn: a stella search through the run's stella MCP binding,
 * then the library: open it, search, open the first result, read it, and
 * try the account page, which asks for a sign-in. It answers citing the
 * decision's title and address. A run that continues the chat only reads
 * the page its tab shows.
 */
const runFakeBrowserAgent = async ({
  browser,
  browserServer,
  scenario,
  stella,
  stellaServer,
  start,
}: {
  browser: McpEndpoint;
  browserServer: string;
  /**
   * `act` searches by typing and clicking; `read` only opens and reads;
   * `continue` reads the page the chat's tab shows, as its last run left it.
   */
  scenario: "act" | "continue" | "read";
  stella: McpEndpoint;
  stellaServer: string;
  start: string;
}): Promise<{
  steps: FakeAgentStep[];
  answer: string;
  /** The canaries the decision's page text held, as the agent read it. */
  read: string[];
  /** The reading scenario's own record of its steps. */
  notes?: ReadScenarioNotes;
  /** What the chat's tab showed to a run that continued the chat. */
  continued?: { title: string | null; text: string };
}> => {
  const steps: FakeAgentStep[] = [];
  let requestId = 0;
  const initialized = new Set<string>();
  const call = async (
    server: string,
    endpoint: McpEndpoint,
    tool: string,
    args: Record<string, unknown>,
  ) => {
    if (!initialized.has(server)) {
      initialized.add(server);
      requestId += 1;
      await mcpCall({
        endpoint,
        id: requestId,
        method: "initialize",
        params: {
          capabilities: {},
          clientInfo: { name: "fake-agent", version: "0" },
          protocolVersion: "2025-06-18",
        },
      });
    }
    requestId += 1;
    const result = v.parse(
      toolResultSchema,
      await mcpCall({
        endpoint,
        id: requestId,
        method: "tools/call",
        params: {
          arguments: args,
          name: tool,
        },
      }),
    );
    const text = result.content.map((block) => block.text).join("");
    steps.push({
      id: `call-${String(requestId)}`,
      server,
      tool,
      arguments: args,
      text,
      isError: result.isError === true,
    });
    return text;
  };
  await call(stellaServer, stella, "search_case_law", { query: FIXTURE_QUERY });
  if (scenario === "continue") {
    // The page may still be loading again after the sign-in: the agent
    // looks a few times, as one told the member signed in would.
    const look = async () =>
      v.safeParse(
        pageSchema,
        JSON.parse(await call(browserServer, browser, "snapshot", {})),
      );
    let shown = await look();
    for (let tries = 1; !shown.success && tries < 10; tries += 1) {
      await Bun.sleep(300);
      shown = await look();
    }
    return {
      answer: "Read the page the chat's tab shows.",
      continued: shown.success
        ? { text: shown.output.text, title: shown.output.title }
        : { text: "", title: null },
      read: [],
      steps,
    };
  }
  if (scenario === "read") {
    const reader = await runFakeBrowserReader({
      call: async (tool, args) =>
        await call(browserServer, browser, tool, args),
      start,
    });
    return { ...reader, steps };
  }
  const page = (text: string) => v.parse(pageSchema, JSON.parse(text));
  const refOf = (
    elements: v.InferOutput<typeof pageSchema>["elements"],
    role: string,
    name?: string,
  ) =>
    elements.find(
      (element) =>
        element.role === role && (name === undefined || element.name === name),
    )?.ref ?? panic(`The page has no ${role} ${name ?? ""}`);

  const home = page(await call(browserServer, browser, "open", { url: start }));
  await call(browserServer, browser, "type", {
    ref: refOf(home.elements, "searchbox"),
    text: FIXTURE_QUERY,
  });
  const typed = page(await call(browserServer, browser, "snapshot", {}));
  const results = page(
    await call(browserServer, browser, "click", {
      ref: refOf(typed.elements, "button", "Search"),
    }),
  );
  const decision = page(
    await call(browserServer, browser, "click", {
      ref: refOf(results.elements, "link", DECISION.title),
    }),
  );
  // The agent read the decision, canaries and all: what follows proves they
  // went no further.
  const read = FIXTURE_CANARIES.filter((canary) =>
    decision.text.includes(canary),
  );
  // Not a search field: the member is asked first.
  await call(browserServer, browser, "type", {
    ref: refOf(decision.elements, "textbox", "Note"),
    text: "Check the notice period",
  });
  await call(browserServer, browser, "open", {
    url: new URL("/account", start).href,
  });
  return {
    read,
    steps,
    answer: `The notice period runs from delivery, as held in [${decision.title}](${decision.url}).`,
  };
};

/** What the reading agent noted of its steps, for the test; no page text. */
type ReadScenarioNotes = {
  /** Windows of the decision it read: the first, then by cursor. */
  windows: number;
  /** Text matches find counted, and the headings it listed. */
  matches: number;
  headings: string[];
  /** What a click answered on a browser that only reads. */
  clickRefused: string | null;
  /** The status the sign-in page answered. */
  signIn: string | null;
  /** What the probe page printed about `navigator.webdriver`. */
  webdriver: string | null;
};

const windowSchema = v.object({
  window: v.object({ next: v.optional(v.string()) }),
});

const foundSchema = v.object({
  matches: v.optional(v.array(v.object({ cursor: v.string() }))),
  total: v.optional(v.number()),
  headings: v.optional(v.array(v.object({ text: v.string() }))),
});

const refusalSchema = v.object({
  status: v.string(),
  refused: v.optional(v.string()),
});

/**
 * The agent's turn on a browser that only reads: a stella search, then the
 * library's results page by its address, the decision read a window at a
 * time, find and the outline, a click it is refused, the probe page, the
 * sign-in page it leaves its tab on, and an answer citing the decision.
 */
const runFakeBrowserReader = async ({
  call,
  start,
}: {
  call: (tool: string, args: Record<string, unknown>) => Promise<string>;
  start: string;
}): Promise<{ answer: string; read: string[]; notes: ReadScenarioNotes }> => {
  const page = (text: string) => v.parse(pageSchema, JSON.parse(text));
  const results = page(
    await call("open", {
      url: new URL(`/search?q=${encodeURIComponent(FIXTURE_QUERY)}`, start)
        .href,
    }),
  );
  const href =
    results.elements.find(
      ({ name, role }) => role === "link" && name === DECISION.title,
    )?.href ?? panic("The results list no decision");
  const first = page(await call("open", { url: href }));
  const texts = [first.text];
  const clicked = v.parse(
    refusalSchema,
    JSON.parse(
      await call("click", {
        ref: first.elements.at(0)?.ref ?? panic("The decision has no link"),
      }),
    ),
  );
  let next = v.parse(windowSchema, JSON.parse(await call("snapshot", {})))
    .window.next;
  while (next !== undefined && texts.length < 5) {
    const text = await call("snapshot", { cursor: next });
    texts.push(page(text).text);
    next = v.parse(windowSchema, JSON.parse(text)).window.next;
  }
  const found = v.parse(
    foundSchema,
    JSON.parse(await call("find", { query: FIXTURE_QUERY })),
  );
  const match = found.matches?.at(0)?.cursor;
  if (match !== undefined) {
    page(await call("snapshot", { cursor: match }));
  }
  const outline = v.parse(
    foundSchema,
    JSON.parse(await call("find", { headings: true })),
  );
  const probe = page(
    await call("open", { url: new URL("/probe", start).href }),
  );
  // Last, so the chat's tab is left on the page the member signs in on.
  const signIn = v.parse(
    refusalSchema,
    JSON.parse(await call("open", { url: new URL("/account", start).href })),
  );
  return {
    answer: `The notice period runs from delivery, as held in [${first.title}](${first.url}).`,
    notes: {
      clickRefused: clicked.refused ?? null,
      headings: (outline.headings ?? []).map(({ text }) => text),
      matches: found.total ?? 0,
      signIn: signIn.status,
      webdriver: /webdriver: (\w+)/u.exec(probe.text)?.[1] ?? null,
      windows: texts.length,
    },
    read: FIXTURE_CANARIES.filter((canary) =>
      texts.some((text) => text.includes(canary)),
    ),
  };
};

/** The decision the agent cites, for the test to look for in the answer. */
export const FIXTURE_CITATION = DECISION;

const bearerSchema = v.pipe(
  v.string(),
  v.regex(/^Bearer \S+$/u),
  v.transform((header) => header.slice("Bearer ".length)),
);

const codexServerSchema = v.object({
  url: v.string(),
  http_headers: v.object({ Authorization: bearerSchema }),
});

const claudeServerSchema = v.object({
  url: v.string(),
  headers: v.object({ Authorization: bearerSchema }),
});

/** The MCP servers a Codex `thread/start` configured, by name. */
export const codexMcpEndpoints = (
  params: unknown,
): Map<string, McpEndpoint> => {
  const config: unknown =
    typeof params === "object" && params !== null
      ? Reflect.get(params, "config")
      : undefined;
  const endpoints = new Map<string, McpEndpoint>();
  if (typeof config !== "object" || config === null) {
    return endpoints;
  }
  for (const [key, value] of Object.entries(config)) {
    const server = v.safeParse(codexServerSchema, value);
    if (key.startsWith("mcp_servers.") && server.success) {
      endpoints.set(key.slice("mcp_servers.".length), {
        token: server.output.http_headers.Authorization,
        url: server.output.url,
      });
    }
  }
  return endpoints;
};

/** The MCP servers a Claude Code `mcp_set_servers` registered, by name. */
export const claudeMcpEndpoints = (
  servers: unknown,
): Map<string, McpEndpoint> =>
  new Map(
    Object.entries(
      typeof servers === "object" && servers !== null ? servers : {},
    ).flatMap(([name, value]) => {
      const server = v.safeParse(claudeServerSchema, value);
      return server.success
        ? [
            [
              name,
              {
                token: server.output.headers.Authorization,
                url: server.output.url,
              },
            ] as const,
          ]
        : [];
    }),
  );

const browseScenario = (value: string | undefined) =>
  value === "continue" || value === "read" ? value : "act";

/**
 * The agent's turn against the servers a harness registered, starting at
 * `FAKE_BROWSER_START`.
 */
export const browseAsAgent = async ({
  browserServer,
  endpoints,
  stellaServer,
}: {
  browserServer: string;
  endpoints: ReadonlyMap<string, McpEndpoint>;
  stellaServer: string;
}) =>
  await runFakeBrowserAgent({
    browser:
      endpoints.get(browserServer) ?? panic("No browser server registered"),
    browserServer,
    stella: endpoints.get(stellaServer) ?? panic("No stella server registered"),
    stellaServer,
    scenario: browseScenario(process.env["FAKE_BROWSER_SCENARIO"]),
    start:
      process.env["FAKE_BROWSER_START"] ?? panic("FAKE_BROWSER_START is unset"),
  });
