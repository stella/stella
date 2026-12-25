import { describe, expect, test } from "bun:test";

import {
  checkWebWriteBaseline,
  describeWebWrite,
  rewriteWebWriteBaseline,
  servedAuthRoutes,
  staleAuthReasons,
  webWriteBaseline,
} from "./check-web-write-coverage";
import {
  inspectWebWrites,
  type ServedRoute,
  type WebWrite,
} from "./web-write-coverage";
import {
  announcedRouteKey,
  checkWriteResourceGaps,
  mutationLines,
  type RouteAnnouncement,
  type StandingGap,
  writeResourceGaps,
} from "./write-resource-map";

const API = {
  file: "apps/web/src/lib/api.ts",
  text: `import { createApiClient } from "@stll/api-client";
export const apiClient = createApiClient("/");
export const api = apiClient.v1;`,
};
const PAGE = "apps/web/src/features/tasks/page.tsx";
const HELPERS = "apps/web/src/features/tasks/helpers.ts";
const IMPORTS = `import { api } from "@/lib/api";
import { resourceMutation, useResourceMutation } from "@/lib/workspace-realtime";
import { Result } from "better-result";
`;
const ROUTES: ServedRoute[] = [
  { method: "PUT", path: "/v1/tasks/:taskId", declares: "resource-updates" },
  { method: "POST", path: "/v1/tasks", declares: "nothing" },
  { method: "POST", path: "/v1/tasks/search", declares: "read" },
  { method: "POST", path: "/v1/tasks/seen", declares: "no-resource-updates" },
];

const inspect = (page: string, others: Record<string, string> = {}) =>
  inspectWebWrites({
    sources: [
      API,
      { file: PAGE, text: `${IMPORTS}${page}` },
      ...Object.entries(others).map(([file, text]) => ({ file, text })),
    ],
    routes: ROUTES,
  });
/** `covered`, `server-read`, `server-unlisted`, or why a write is open. */
const outcomes = (page: string, others?: Record<string, string>) =>
  inspect(page, others).map(({ outcome, route }) =>
    outcome.type === "open"
      ? `${route}: ${outcome.reason}`
      : `${route}: ${outcome.type}`,
  );

const PUT = "PUT /v1/tasks/:";
const POST = "POST /v1/tasks";

describe("covered writes", () => {
  const cases: Record<string, string> = {
    "inside resourceMutation": `
      export const save = () => resourceMutation({
        mutation: "save",
        mutationFn: async (task) => await api.tasks({ taskId: task.id }).put(task),
      });`,
    "inside useResourceMutation": `
      export const useSave = () => useResourceMutation({
        mutationFn: (task) => api.tasks({ taskId: task.id }).put(task),
      });`,
    "through a named helper": `
      const send = async (task) => await api.tasks({ taskId: task.id }).put(task);
      export const useSave = () => useResourceMutation({ mutationFn: async (task) => await send(task) });
      export const useSaveToo = () => useResourceMutation({ mutationFn: send });`,
    "through a route helper": `
      const route = (id) => api.tasks({ taskId: id });
      export const useSave = () => useResourceMutation({
        mutationFn: async (task) => await route(task.id).put(task),
      });`,
    "in a batch": `
      export const useSave = () => useResourceMutation({
        mutationFn: async (tasks) => await Promise.all(tasks.map(async (task) => await api.tasks({ taskId: task.id }).put(task))),
      });`,
    "in a Result wrapper": `
      export const useSave = () => useResourceMutation({
        mutationFn: async (task) => await Result.tryPromise({ try: async () => await api.tasks({ taskId: task.id }).put(task) }),
      });`,
    "in a callback a helper waits for": `
      const settle = async (run) => { await run(); };
      export const useSave = () => useResourceMutation({
        mutationFn: async (task) => { await settle(async () => await api.tasks({ taskId: task.id }).put(task)); },
      });`,
    "in the option a hook's result waits for": `
      const useSubmit = () => {
        const run = 1;
        return { run: async ({ send }) => await send(run) };
      };
      export const useSave = () => {
        const submit = useSubmit();
        return useResourceMutation({
          mutationFn: async (task) => await submit.run({ send: async () => await api.tasks({ taskId: task.id }).put(task) }),
        });
      };`,
    "through a member of a constant": `
      const transport = { open: async (task) => await api.tasks({ taskId: task.id }).put(task) };
      export const useSave = () => useResourceMutation({ mutationFn: async (task) => await transport.open(task) });`,
  };
  for (const [name, page] of Object.entries(cases)) {
    test(name, () => {
      expect(outcomes(page)).toEqual([`${PUT}: covered`]);
    });
  }

  test("through a helper of another module", () => {
    expect(
      outcomes(
        `import { send as write } from "./helpers";
        export const useSave = () => useResourceMutation({ mutationFn: async (task) => await write(task) });`,
        {
          [HELPERS]: `import { api } from "@/lib/api";
            export const send = async (task) => await api.tasks({ taskId: task.id }).put(task);`,
        },
      ),
    ).toEqual([`${PUT}: covered`]);
  });
});

describe("routes the server classifies", () => {
  test("a read and a route without resource updates need no declaration", () => {
    expect(
      outcomes(`
        export const search = async () => await api.tasks.search.post({});
        export const seen = async () => await api.tasks.seen.post({});
        export const create = async () => await api.tasks.post({});`),
    ).toEqual([
      "POST /v1/tasks/search: server-read",
      "POST /v1/tasks/seen: server-unlisted",
      `${POST}: \`create\` is never called`,
    ]);
  });

  test("a route the API does not serve is a finding", () => {
    expect(
      outcomes(`
        export const useSave = () => useResourceMutation({ mutationFn: async () => await api.gone.post({}) });`),
    ).toEqual(["POST /v1/gone: the API serves no such route"]);
  });

  test("a read is no write", () => {
    expect(
      outcomes(`export const load = async () => await api.tasks.get();`),
    ).toEqual([]);
  });
});

/** Refused shapes: the write, and the words the finding must carry. */
const REFUSED: Record<string, { page: string; reason: string }> = {
  "a plain useMutation": {
    page: `import { useMutation } from "@tanstack/react-query";
      export const useCreate = () => useMutation({ mutationFn: async () => await api.tasks.post({}) });`,
    reason: "option of `useMutation`",
  },
  "an owner of the same name from elsewhere": {
    page: `import { useResourceMutation as other } from "./other";
      export const useCreate = () => other({ mutationFn: async () => await api.tasks.post({}) });`,
    reason: "option of `other`",
  },
  "a local function named like the owner": {
    page: `const page = (resourceMutation) => resourceMutation({ mutationFn: async () => await api.tasks.post({}) });`,
    reason: "option of `resourceMutation`",
  },
  "an undo write beside a declared write": {
    page: `export const useCreate = () => useResourceMutation({
        mutationFn: async () => { await api.tasks.search.post({}); },
        onSuccess: async () => { await api.tasks.post({}); },
      });`,
    reason: "it runs in `onSuccess`, outside the mutation function",
  },
  "the queryClient option": {
    page: `export const useCreate = () => useResourceMutation({
        queryClient: async () => await api.tasks.post({}),
        mutationFn: async () => {},
      });`,
    reason: "it runs in `queryClient`, outside the mutation function",
  },
  "an undo write in a callback inside the mutation function": {
    page: `export const useCreate = () => useResourceMutation({
        mutationFn: async () => { toast({ onClick: async () => await api.tasks.post({}) }); },
      });`,
    reason: "it runs in the `onClick` option of `toast`",
  },
  "a hook received as an argument": {
    page: `const useCreate = (useOwner) => useOwner({ mutationFn: async () => await api.tasks.post({}) });
      export const usePage = () => useCreate(useResourceMutation);`,
    reason: "option of `useOwner`",
  },
  "a hook inside an options object": {
    page: `const useCreate = ({ hook }) => hook({ mutationFn: async () => await api.tasks.post({}) });
      export const usePage = () => useCreate({ hook: useResourceMutation });`,
    reason: "option of `hook`",
  },
  "a raw write in the factory of a declared mutation": {
    page: `export const createSave = () => { api.tasks.post({}); return resourceMutation({ mutationFn: async () => {} }); };`,
    reason: "it is not awaited or returned",
  },
  "a raw write in an argument to that factory": {
    page: `const createSave = (input) => resourceMutation({ mutationFn: async () => await load(input) });
      export const save = () => createSave(api.tasks.post({}));`,
    reason: "it is handed to `createSave` before it is awaited",
  },
  "a helper with one uncovered use": {
    page: `const send = async () => await api.tasks.post({});
      export const useCreate = () => useResourceMutation({ mutationFn: send });
      export const onClick = async () => { await send(); };`,
    reason: "`onClick` is never called",
  },
  "helpers that only call each other": {
    page: `const first = async () => { await api.tasks.post({}); await second(); };
      const second = async () => { await first(); };`,
    reason: "it runs in a cycle of helpers",
  },
  "a helper passed on as a value": {
    page: `const send = async () => await api.tasks.post({});
      register(send);
      export const useCreate = () => useResourceMutation({ mutationFn: send });`,
    reason: "it runs in a callback of `register`",
  },
  "a parameter that shares the helper's name": {
    page: `const send = async () => await api.tasks.post({});
      export const useCreate = (send) => useResourceMutation({ mutationFn: async () => await send() });`,
    reason: "`send` is never called",
  },
  "a reassigned helper": {
    page: `async function send() { await api.tasks.post({}); }
      send = async () => {};
      export const useCreate = () => useResourceMutation({ mutationFn: async () => await send() });`,
    reason: "`send` is reassigned",
  },
  "a write nothing waits for": {
    page: `export const useCreate = () => useResourceMutation({ mutationFn: async () => { api.tasks.post({}); } });`,
    reason: "it is not awaited or returned",
  },
  "a detached write": {
    page: `export const useCreate = () => useResourceMutation({ mutationFn: async () => { detached(api.tasks.post({}), "x"); } });`,
    reason: "it is handed to `detached` before it is awaited",
  },
  "a write only tested": {
    page: `export const useCreate = () => useResourceMutation({ mutationFn: async () => await (api.tasks.post({}) ? 1 : 2) });`,
    reason: "it is not awaited or returned",
  },
  "a write left of &&": {
    page: `export const useCreate = () => useResourceMutation({ mutationFn: async () => await (api.tasks.post({}) && 2) });`,
    reason: "it is not awaited or returned",
  },
  "a batch nothing collects": {
    page: `export const useCreate = () => useResourceMutation({ mutationFn: async (tasks) => await tasks.map(async () => await api.tasks.post({})) });`,
    reason: "it is not awaited or returned",
  },
  "an assigned promise nothing waits for": {
    page: `export const useCreate = () => useResourceMutation({ mutationFn: async () => { const sent = api.tasks.post({}); log(sent); } });`,
    reason: "the promise it is assigned to is not awaited there",
  },
  "a callback the helper does not wait for": {
    page: `const later = async (run) => { setTimeout(run, 1000); };
      export const useCreate = () => useResourceMutation({
        mutationFn: async () => { await later(async () => await api.tasks.post({})); },
      });`,
    reason: "it runs in a callback of `later`",
  },
  "a generator nothing iterates": {
    page: `export const useCreate = () => useResourceMutation({ mutationFn: async function* () { await api.tasks.post({}); } });`,
    reason: "it runs in a generator",
  },
  "a write at module level": {
    page: `await api.tasks.post({});`,
    reason: "it runs when its module loads",
  },
  "a method passed as a value": {
    page: `export const useCreate = () => useResourceMutation({ mutationFn: api.tasks.post });`,
    reason: "its method is passed on as a value",
  },
  "an aliased client": {
    page: `const client = api;
      const { tasks } = { tasks: client.tasks };
      export const create = async () => await client.tasks.post({});`,
    reason: "`create` is never called",
  },
};

describe("refused writes", () => {
  for (const [name, { page, reason }] of Object.entries(REFUSED)) {
    test(name, () => {
      const found = outcomes(page).filter((line) => line.startsWith(POST));
      const open = found.filter((line) => !line.startsWith(`${POST}/`));
      expect(open).toEqual([expect.stringContaining(reason)]);
    });
  }

  test("a helper whose module is taken whole", () => {
    const helper = {
      [HELPERS]: `import { api } from "@/lib/api";
        export const send = async () => await api.tasks.post({});`,
    };
    const owner = `import { send } from "./helpers";
      export const useCreate = () => useResourceMutation({ mutationFn: send });`;
    expect(outcomes(owner, helper)).toEqual([`${POST}: covered`]);
    for (const whole of [
      `import * as helpers from "./helpers"; helpers.send();`,
      `export { send as other } from "./helpers";`,
      `export * from "./helpers";`,
      `const helpers = await import("./helpers"); helpers.send();`,
      `const { send: other = own } = await import("./helpers"); other();`,
      `const { send: other, ...rest } = await import("./helpers"); other();`,
      `export const { send: other } = await import("./helpers");`,
    ]) {
      expect(outcomes(`${owner}\n${whole}`, helper)).toEqual([
        expect.stringContaining("its module is imported or re-exported whole"),
      ]);
    }
  });

  test("a helper product code hands to a fixture", () => {
    const writes = inspectWebWrites({
      sources: [
        API,
        {
          file: PAGE,
          text: `${IMPORTS}import "./page.fixtures";
          export const send = async () => await api.tasks.post({});
          export const useCreate = () => useResourceMutation({ mutationFn: send });`,
        },
      ],
      fixtures: new Map([
        [
          "apps/web/src/features/tasks/page.fixtures.ts",
          () => `import { send } from "./page"; setInterval(send, 1);`,
        ],
      ]),
      routes: ROUTES,
    });
    expect(writes.map(({ outcome }) => outcome.type)).toEqual(["open"]);
  });
});

describe("clients the scan cannot follow", () => {
  const cases: Record<string, { page: string; expected: string }> = {
    "a dynamic path": {
      page: `export const send = async (kind) => await api[kind].post({});`,
      expected: "ANY /v1/*: its path is computed at run time",
    },
    "a dynamic method": {
      page: `export const send = async (method) => await api.tasks[method]({});`,
      expected: "ANY /v1/tasks/*: its path is computed at run time",
    },
    "a client handed to a function": {
      page: `export const writes = createWrites(api);`,
      expected: "ANY /v1/*: the client is handed on as a value",
    },
    "a destructured client": {
      page: `const { tasks } = api; tasks.post({});`,
      expected: "ANY /v1/*: the client is handed on as a value",
    },
    "a reassigned alias": {
      page: `let client = api; client = other; client.tasks.post({});`,
      expected: "ANY /v1/*: the client is handed on as a value",
    },
    "an async route helper": {
      page: `const route = async () => api.tasks; (await route()).post({});`,
      expected: "ANY /v1/tasks/*: the client is handed on as a value",
    },
    "a route helper passed on": {
      page: `const route = () => api.tasks; register(route);`,
      expected: "ANY /v1/tasks/*: a route helper is used without calling it",
    },
    "a second client": {
      page: `import { createApiClient } from "@stll/api-client";
        const own = createApiClient("/"); own.v1.tasks.post({});`,
      expected: "ANY /*: a second API client is created",
    },
    "a client factory namespace": {
      page: `import * as client from "@stll/api-client";
        client.createApiClient("/").v1.tasks.post({});`,
      expected: "ANY /*: the client factory is imported as a namespace",
    },
  };
  for (const [name, { page, expected }] of Object.entries(cases)) {
    test(name, () => {
      expect(outcomes(page)).toEqual([expect.stringContaining(expected)]);
    });
  }

  test("a client module taken whole", () => {
    const found = outcomes(
      `import * as client from "@/lib/api"; client.api.tasks.post({});`,
    );
    expect(found.length).toBeGreaterThan(0);
    for (const line of found) {
      expect(line).toContain("its module is imported or re-exported whole");
    }
  });

  test("an import computed at run time stops the scan", () => {
    expect(() => inspect(`const page = await import(name);`)).toThrow(
      "imports a module computed at run time",
    );
  });

  test("a client export the scan cannot follow stops it", () => {
    expect(() =>
      inspectWebWrites({
        sources: [
          {
            file: API.file,
            text: `${API.text.split("\n").slice(0, 2).join("\n")}
              export const api = { v1: apiClient }.v1;`,
          },
        ],
        routes: ROUTES,
      }),
    ).toThrow("cannot follow the api client");
  });

  test("a missing client module stops it", () => {
    expect(() => inspectWebWrites({ sources: [], routes: ROUTES })).toThrow(
      "is not scanned",
    );
  });
});

const CREATE = `export const useCreate = () => { const onSave = async () => await api.tasks.post({}); };`;
const createWrites = (file: string, source = CREATE): WebWrite[] =>
  inspectWebWrites({
    sources: [API, { file, text: `${IMPORTS}${source}` }],
    routes: ROUTES,
  });

describe("the baseline", () => {
  const writes = createWrites(PAGE);
  const recorded = { [`${PAGE}#useCreate/onSave ${POST}`]: 1 };

  test("names a write by file, function and route, not by line", () => {
    expect(webWriteBaseline(writes)).toEqual(recorded);
    expect(webWriteBaseline(createWrites(PAGE, `\n\n\n${CREATE}`))).toEqual(
      recorded,
    );
  });

  test("holds on introduction and when nothing changed", () => {
    for (const committed of [null, recorded]) {
      expect(checkWebWriteBaseline({ writes, recorded, committed })).toEqual(
        [],
      );
    }
  });

  test("reports an unrecorded write with its route and next step", () => {
    const [error] = checkWebWriteBaseline({
      writes,
      recorded: {},
      committed: {},
    });
    expect(error).toContain(`${POST} at ${PAGE}:`);
    expect(error).toContain("useResourceMutation");
    expect(error).toContain("noResourceSetUpdates");
  });

  test("a client the scan lost is told to call the method in place", () => {
    expect(
      inspect(`register(api);`).map((write) => describeWebWrite(write)),
    ).toEqual([expect.stringContaining("so the check can read its route")]);
  });

  test("reports a stale entry", () => {
    expect(
      checkWebWriteBaseline({ writes: [], recorded, committed: recorded }),
    ).toEqual([expect.stringContaining("Stale baseline entry")]);
  });

  test("cannot grow by recording the new write", () => {
    expect(checkWebWriteBaseline({ writes, recorded, committed: {} })).toEqual([
      expect.stringContaining("this entry is new"),
    ]);
    expect(rewriteWebWriteBaseline({ writes, committed: {} })).toEqual({
      errors: [expect.stringContaining(POST)],
    });
  });

  test("cannot grow a recorded count", () => {
    const twice = createWrites(
      PAGE,
      `export const useCreate = () => { const onSave = async () => { await api.tasks.post({}); await api.tasks.post({}); }; };`,
    );
    expect(
      checkWebWriteBaseline({
        writes: twice,
        recorded: webWriteBaseline(twice),
        committed: recorded,
      }),
    ).toEqual([expect.stringContaining("this entry is new")]);
  });

  test("follows a moved write, once per vacated entry", () => {
    const moved = createWrites(HELPERS);
    const after = webWriteBaseline(moved);
    expect(
      checkWebWriteBaseline({
        writes: moved,
        recorded: after,
        committed: recorded,
      }),
    ).toEqual([]);
    const elsewhere = createWrites("apps/web/src/features/tasks/other.ts");
    expect(
      checkWebWriteBaseline({
        writes: [...moved, ...elsewhere],
        recorded: { ...after, ...webWriteBaseline(elsewhere) },
        committed: recorded,
      }),
    ).toEqual([expect.stringContaining("this entry is new")]);
    expect(
      checkWebWriteBaseline({
        writes: [...moved, ...writes],
        recorded: { ...after, ...recorded },
        committed: recorded,
      }),
    ).toEqual([expect.stringContaining("this entry is new")]);
  });

  test("a vacated entry makes no room for another route", () => {
    const other = createWrites(
      PAGE,
      `export const useCreate = () => { const onSave = async () => await api.tasks({ taskId: 1 }).put({}); };`,
    );
    expect(
      checkWebWriteBaseline({
        writes: other,
        recorded: webWriteBaseline(other),
        committed: recorded,
      }),
    ).toEqual([expect.stringContaining("this entry is new")]);
  });
});

describe("a client handed to a function", () => {
  const send = "await client.tasks({ taskId: task.id }).put(task)";
  const covered: Record<string, string> = {
    argument: `
      const send = async (client, task) => ${send};
      export const useSave = () => useResourceMutation({ mutationFn: async (task) => await send(api, task) });`,
    option: `
      const send = async ({ client, task }) => ${send};
      export const useSave = () => useResourceMutation({ mutationFn: async (task) => await send({ client: api, task }) });`,
  };
  for (const [name, page] of Object.entries(covered)) {
    test(`its writes are read through an ${name}`, () => {
      expect(outcomes(page)).toEqual([`${PUT}: covered`]);
    });
  }

  test("each write inside is its own finding", () => {
    expect(
      outcomes(`
        const createWrites = (client) => ({
          save: async (task) => ${send},
          create: async () => await client.tasks.post({}),
        });
        export const writes = createWrites(api);`),
    ).toEqual([
      `${PUT}: it runs in the \`save\` option`,
      `${POST}: it runs in the \`create\` option`,
    ]);
  });

  test("a route handed on keeps its path", () => {
    expect(
      outcomes(`
        const send = async ({ route }) => await route.post({});
        export const create = () => { send({ route: api.tasks }); };`),
    ).toEqual([expect.stringContaining(`${POST}: \`send\` at ${PAGE}:`)]);
  });

  const refused: Record<string, string> = {
    "an unknown callee": `
      import { createWrites } from "elsewhere";
      createWrites(api);`,
    "a reassigned parameter": `
      const send = async (client) => { client = other; await client.tasks.post({}); };
      send(api);`,
    "a parameter with a default": `
      const send = async (client = other) => { await client.tasks.post({}); };
      send(api);`,
    "an options object kept whole": `
      const send = async (options) => { await options.client.tasks.post({}); };
      send({ client: api });`,
    "an argument after a spread": `
      const send = async (first, client) => { await client.tasks.post({}); };
      send(...firsts, api);`,
  };
  for (const [name, page] of Object.entries(refused)) {
    test(`${name} is not followed`, () => {
      expect(outcomes(page)).toEqual([
        expect.stringContaining(
          "ANY /v1/*: the client is handed on as a value",
        ),
      ]);
    });
  }
});

describe("arrays of promises", () => {
  const save = "async (task) => await api.tasks({ taskId: task.id }).put(task)";
  const batch = (promises: string) => `
    export const useSave = () => useResourceMutation({
      mutationFn: async (tasks) => { await Promise.all(${promises}); },
    });`;

  test("a spread array is waited for", () => {
    expect(outcomes(batch(`[...tasks.map(${save}), refresh()]`))).toEqual([
      `${PUT}: covered`,
    ]);
  });

  for (const [name, promises] of Object.entries({
    "an array inside an array": `[tasks.map(${save}), refresh()]`,
    "an array returned into an array": `groups.map((tasks) => [tasks.map(${save})])`,
    "an array spread as arguments": `...tasks.map(${save})`,
    "an array spread into another call": `keep(...tasks.map(${save}))`,
    "a promise spread as an array": `[...api.tasks({ taskId: 1 }).put({})]`,
  })) {
    test(`${name} is not waited for`, () => {
      expect(outcomes(batch(promises))).toEqual([
        expect.stringMatching(/an array inside an array|it is not awaited/u),
      ]);
    });
  }
});

test("an owner reached through a namespace names the import to use", () => {
  expect(
    outcomes(`
      import * as realtime from "@/lib/workspace-realtime";
      export const useSave = () => realtime.useResourceMutation({ mutationFn: async () => await api.tasks.post({}) });`),
  ).toEqual([
    expect.stringContaining(
      "import `useResourceMutation` or `resourceMutation` by name",
    ),
  ]);
});

const AUTH = {
  file: "apps/web/src/lib/auth-client.ts",
  text: `import { createAuthClient } from "better-auth/react";
const create = (mode) => createAuthClient({ mode });
export const authClient = create("automatic");`,
};
const AUTH_ENDPOINTS = [
  { path: "/update-user", options: { method: "POST" } },
  // No server serves it, so no reason can ever declare it.
  { path: "/organization/made-up-write", options: { method: "POST" } },
  { path: "/organization/list", options: { method: "GET" } },
  { path: "/organization/leave", options: { method: "POST" } },
  { path: "/sign-out", options: { method: "POST" } },
  { path: "/get-session", options: { method: ["GET", "POST"] } },
  { path: "/delete-user/callback", options: { method: "GET" } },
  { path: "/hint", options: { method: "POST" } },
  {
    path: "/server-only",
    options: { method: "GET", metadata: { SERVER_ONLY: true } },
  },
];
const AUTH_ROUTES = servedAuthRoutes({
  endpoints: AUTH_ENDPOINTS,
  disabledPaths: new Set(["/organization/leave"]),
});
const authWrites = (page: string) =>
  inspectWebWrites({
    sources: [
      API,
      AUTH,
      {
        file: PAGE,
        text: `import { useResourceMutation } from "@/lib/workspace-realtime";
import { HINT_PATH } from "@stll/contract/hint";
${page}`,
      },
    ],
    packages: new Map([
      [
        "@stll/contract/hint",
        {
          file: "packages/contract/src/hint.ts",
          text: `export const HINT_PATH = "/hint";`,
        },
      ],
    ]),
    routes: ROUTES,
    authRoutes: AUTH_ROUTES,
  });
const authOutcomes = (page: string) =>
  authWrites(page).map(({ outcome, route }) =>
    outcome.type === "open"
      ? `${route}: ${outcome.reason}`
      : `${route}: ${outcome.type}`,
  );

describe("auth client writes", () => {
  const imported = `import { authClient } from "@/lib/auth-client";`;
  const cases: Record<string, { page: string; expected: string[] }> = {
    "a declared write is covered": {
      page: `${imported}
        export const useSave = () => useResourceMutation({ mutationFn: async (user) => await authClient.updateUser(user) });`,
      expected: ["POST /update-user: covered"],
    },
    "an undeclared write is open": {
      page: `${imported}
        export const useMadeUp = () => useMutation({ mutationFn: async () => await authClient.organization.madeUpWrite({}) });`,
      expected: [
        "POST /organization/made-up-write: it runs in the `mutationFn` option of `useMutation`",
      ],
    },
    "a read needs no declaration": {
      page: `${imported}
        export const list = async () => await authClient.organization.list();`,
      expected: ["GET /organization/list: server-read"],
    },
    "a route with a reason needs no declaration": {
      page: `${imported}
        export const leave = async () => await authClient.signOut();
        export const session = async () => await authClient.getSession();`,
      expected: [
        "POST /sign-out: server-unlisted",
        "POST /get-session: server-read",
      ],
    },
    "a method that sends nothing is no write": {
      page: `${imported}
        export const can = authClient.organization.checkRolePermission({});`,
      expected: [],
    },
    "an alias is followed": {
      page: `${imported}
        const client = authClient;
        const { organization } = client;
        const update = client.updateUser;
        update({});`,
      expected: [
        "ANY /*: the client is handed on as a value the check cannot follow",
        "POST /update-user: it is not awaited or returned",
      ],
    },
    "a method passed as a value is open": {
      page: `${imported}
        export const useSave = () => useResourceMutation({ mutationFn: authClient.updateUser });`,
      expected: [
        "POST /update-user: its method is passed on as a value instead of being called",
      ],
    },
    "a client handed to a function is followed": {
      page: `${imported}
        const save = (client) => { client.updateUser({}); };
        save(authClient);`,
      expected: ["POST /update-user: it is not awaited or returned"],
    },
    "a client handed to unknown code is open": {
      page: `${imported} register(authClient);`,
      expected: [
        "ANY /*: the client is handed on as a value the check cannot follow",
      ],
    },
    "a method computed at run time is open": {
      page: `${imported}
        export const send = async (name) => await authClient.organization[name]({});`,
      expected: ["ANY /organization/*: its path is computed at run time"],
    },
    "a client imported on demand is followed": {
      page: `
        export const one = async () => { const { authClient } = await import("@/lib/auth-client"); authClient.updateUser({}); };
        export const two = () => { import("@/lib/auth-client").then(({ authClient: own }) => { own.updateUser({}); }); };`,
      expected: [
        "POST /update-user: it is not awaited or returned",
        "POST /update-user: it is not awaited or returned",
      ],
    },
    "an untyped call is read by its path": {
      page: `${imported}
        export const one = () => { authClient.$fetch("/update-user", { method: "POST" }); };
        export const two = () => { authClient.$fetch(HINT_PATH, { method: "POST" }); };
        export const three = (path) => { authClient.$fetch(path, { method: "POST" }); };`,
      expected: [
        "POST /update-user: it is not awaited or returned",
        "POST /hint: it is not awaited or returned",
        "ANY /*: its path is computed at run time",
      ],
    },
    "a disabled endpoint is open": {
      page: `${imported}
        export const useLeave = () => useResourceMutation({ mutationFn: async () => await authClient.organization.leave({}) });`,
      expected: ["POST /organization/leave: the API serves no such route"],
    },
    "a second client is followed": {
      page: `import { createAuthClient } from "better-auth/client";
        createAuthClient().updateUser({});`,
      expected: ["POST /update-user: it is not awaited or returned"],
    },
    "a client factory passed on is open": {
      page: `import { createAuthClient } from "better-auth/client";
        register(createAuthClient);`,
      expected: ["ANY /*: the client factory is used without calling it"],
    },
    "a client factory imported whole at run time is open": {
      page: `const auth = await import("better-auth/react");
        await auth.createAuthClient().updateUser({});`,
      expected: [
        "ANY /*: the client factory's module is imported or re-exported whole",
      ],
    },
  };
  for (const [name, { page, expected }] of Object.entries(cases)) {
    test(name, () => {
      expect(authOutcomes(page).toSorted()).toEqual(expected.toSorted());
    });
  }

  test("an app without an auth client stops the scan", () => {
    expect(() =>
      inspectWebWrites({
        sources: [API],
        routes: ROUTES,
        authRoutes: AUTH_ROUTES,
      }),
    ).toThrow("finds no auth client");
  });

  test("only a GET endpoint proves a read", () => {
    const declared = new Map(
      AUTH_ROUTES.map(({ declares, path }) => [path, declares]),
    );
    expect(Object.fromEntries(declared)).toEqual({
      "/update-user": "nothing",
      "/organization/made-up-write": "nothing",
      "/organization/list": "read",
      "/sign-out": "no-resource-updates",
      "/get-session": "read",
      "/delete-user/callback": "nothing",
      "/hint": "nothing",
    });
  });

  test("a reason must excuse a served and called write", () => {
    const reason = {
      declares: "read",
      reason: "it looks something up",
    } as const;
    const stale = staleAuthReasons({
      writes: authWrites(`${imported}
        export const leave = async () => await authClient.signOut();
        export const list = async () => await authClient.organization.list();`),
      routes: AUTH_ROUTES,
      effects: {
        "/sign-out": reason,
        "/organization/list": reason,
        "/update-user": reason,
        "/gone": reason,
      },
    });
    expect(stale).toEqual([
      expect.stringContaining("/organization/list"),
      expect.stringContaining("/update-user"),
      expect.stringContaining("/gone"),
    ]);
  });
});

describe("what a mutation names and its routes announce", () => {
  const TASK_ROUTE = "/tasks/:taskId";
  const SILENT_BY_REASON = {
    type: "none",
    reason: "The timers.changed user event tells the owner.",
  } as const satisfies RouteAnnouncement;
  const gapsOf = ({
    names,
    announcements,
    authWrite = false,
  }: {
    names: readonly string[];
    announcements: readonly (RouteAnnouncement | undefined)[];
    authWrite?: boolean;
  }) =>
    writeResourceGaps({
      mutations: { saveTask: { resources: names } },
      writes: {
        saveTask: [
          ...announcements.map((_, index) => ({
            type: "handler-route",
            method: "PUT",
            route: `${TASK_ROUTE}/${String(index)}`,
          })),
          ...(authWrite
            ? [{ type: "auth-core-endpoint", method: "POST", route: "/task" }]
            : []),
        ],
      },
      routes: new Map(
        announcements.flatMap((announcement, index) =>
          announcement === undefined
            ? []
            : [
                [
                  announcedRouteKey("PUT", `/tasks/:id/${String(index)}`),
                  announcement,
                ] as const,
              ],
        ),
      ),
    }).map(({ id }) => id);
  const announces = (...resources: string[]): RouteAnnouncement => ({
    type: "resources",
    resources,
  });

  test("each route of a mutation announces exactly what it names", () => {
    expect(
      gapsOf({
        names: ["entity", "field"],
        announcements: [
          announces("entity", "field"),
          announces("field", "entity"),
        ],
      }),
    ).toEqual([]);
  });

  test("a resource only one side has is a gap", () => {
    expect(
      gapsOf({
        names: ["entity", "field"],
        announcements: [announces("entity", "contact")],
      }),
    ).toEqual([
      "saveTask missing field PUT /tasks/:/0",
      "saveTask unnamed contact",
    ]);
  });

  test("a route that lacks a resource is a gap beside one that has it", () => {
    expect(
      gapsOf({
        names: ["entity", "field"],
        announcements: [announces("entity", "field"), announces("entity")],
      }),
    ).toEqual(["saveTask missing field PUT /tasks/:/1"]);
  });

  test("a route that declares nothing is a gap even beside one that covers it", () => {
    expect(
      gapsOf({
        names: ["entity"],
        announcements: [announces("entity"), { type: "silent" }],
      }),
    ).toEqual(["saveTask silent PUT /tasks/:/1"]);
  });

  test("a route that announces nothing leaves what the mutation names missing", () => {
    expect(
      gapsOf({ names: ["entity"], announcements: [SILENT_BY_REASON] }),
    ).toEqual(["saveTask missing entity PUT /tasks/:/0"]);
    expect(
      gapsOf({
        names: ["entity"],
        announcements: [SILENT_BY_REASON, announces("entity")],
      }),
    ).toEqual(["saveTask missing entity PUT /tasks/:/0"]);
  });

  test("a route the API does not serve is a gap", () => {
    expect(gapsOf({ names: ["entity"], announcements: [undefined] })).toEqual([
      "saveTask unserved PUT /tasks/:/0",
    ]);
  });

  test("a handler route beside an auth endpoint owes what the mutation names", () => {
    expect(
      gapsOf({
        names: ["user", "entity"],
        announcements: [announces("entity")],
        authWrite: true,
      }),
    ).toEqual(["saveTask missing user PUT /tasks/:/0"]);
    // The auth server announces its own writes; no handler declares them.
    expect(
      gapsOf({ names: ["user"], announcements: [], authWrite: true }),
    ).toEqual([]);
  });

  const gap = {
    mutation: "saveTask",
    id: "saveTask missing field",
    problem: "",
    missing: null,
  };
  const map = { writes: {}, routes: new Map<string, RouteAnnouncement>() };

  test("a new gap fails where the change touches its mutation, and is noted elsewhere", () => {
    const check = (enforced: boolean) =>
      checkWriteResourceGaps({
        ...map,
        gaps: [gap],
        recorded: {},
        committed: {},
        enforces: () => enforced,
      });
    expect(check(true)).toMatchObject({
      errors: [expect.any(String)],
      notes: [],
    });
    expect(check(false)).toMatchObject({
      errors: [],
      notes: [expect.any(String)],
    });
  });

  test("a recorded gap passes, and its record only shrinks", () => {
    const recorded = {
      [gap.id]: {
        kind: "reason",
        reason: "The worker announces the field.",
      } as const,
    };
    const enforces = () => true;
    expect(
      checkWriteResourceGaps({
        ...map,
        gaps: [gap],
        recorded,
        committed: recorded,
        enforces,
      }),
    ).toEqual({ errors: [], notes: [] });
    expect(
      checkWriteResourceGaps({
        ...map,
        gaps: [gap],
        recorded,
        committed: {},
        enforces,
      }).errors,
    ).toEqual([
      `The resource gaps only shrink, but this one is new: ${gap.id}`,
    ]);
    expect(
      checkWriteResourceGaps({
        ...map,
        gaps: [],
        recorded,
        committed: recorded,
        enforces,
      }).errors,
    ).toEqual([`Stale resource gap, drop it with --write: ${gap.id}`]);
  });

  test("a checked kind takes no plain reason instead", () => {
    const kindChange = (before: StandingGap, after: StandingGap) =>
      checkWriteResourceGaps({
        ...map,
        gaps: [gap],
        recorded: { [gap.id]: after },
        committed: { [gap.id]: before },
        enforces: () => true,
      }).errors;
    const plain = { kind: "reason", reason: "The worker does it." } as const;
    for (const checked of [
      { kind: "step", announcedBy: "PUT /tasks/:" },
      {
        kind: "announced-before",
        announcedBy: "PUT /tasks/:",
        reason: "Changes no field.",
      },
      { kind: "other-kind", of: "field", announcedBy: "PUT /tasks/:" },
      { kind: "user-event", event: "timers.changed" },
    ] as const) {
      expect(kindChange(checked, plain)).toEqual([
        `A gap of the checked kind "${checked.kind}" takes no plain reason instead: ${gap.id}`,
      ]);
    }
    expect(kindChange(plain, plain)).toEqual([]);
  });

  describe("the kind of a recorded gap", () => {
    const routes = new Map<string, RouteAnnouncement>([
      ["PUT /tasks/:", announces("field")],
      ["POST /tasks/:/draft", announces("entity")],
      ["POST /tasks/:/close", announces("entity", "field")],
      ["POST /tasks/:/timer", SILENT_BY_REASON],
      ["POST /tasks/:/other", announces("field")],
    ]);
    const writes = {
      saveTask: ["", "/draft", "/timer", "/close"].map((step) => ({
        type: "handler-route",
        method: step === "" ? "PUT" : "POST",
        route: `/tasks/:taskId${step}`,
      })),
    };
    const errorsOf = (standing: StandingGap, route = "POST /tasks/:/draft") => {
      const recorded = { "saveTask missing": standing };
      return checkWriteResourceGaps({
        gaps: [
          {
            mutation: "saveTask",
            id: "saveTask missing",
            problem: "",
            missing: { resource: "field", route },
          },
        ],
        writes,
        routes,
        recorded,
        committed: recorded,
        enforces: () => true,
      }).errors;
    };

    test("a step names a later route of the save that announces the resource", () => {
      expect(
        errorsOf({ kind: "step", announcedBy: "POST /tasks/:/close" }),
      ).toEqual([]);
      for (const [announcedBy, problem] of [
        ["PUT /tasks/:", "is no later step"],
        ["POST /tasks/:/draft", "does not announce field"],
        ["POST /tasks/:/timer", "does not announce field"],
        ["POST /tasks/:/other", "does not write"],
      ] as const) {
        expect(errorsOf({ kind: "step", announcedBy })).toEqual([
          expect.stringContaining(problem),
        ]);
      }
    });

    test("a resource announced before names an earlier route", () => {
      const reason = "Changes no field.";
      expect(
        errorsOf({
          kind: "announced-before",
          announcedBy: "PUT /tasks/:",
          reason,
        }),
      ).toEqual([]);
      expect(
        errorsOf({
          kind: "announced-before",
          announcedBy: "POST /tasks/:/close",
          reason,
        }),
      ).toEqual([expect.stringContaining("is no earlier step")]);
    });

    test("another kind of item names the route that announces it", () => {
      expect(
        errorsOf({
          kind: "other-kind",
          of: "field",
          announcedBy: "PUT /tasks/:",
        }),
      ).toEqual([]);
      expect(
        errorsOf({
          kind: "other-kind",
          of: "field",
          announcedBy: "POST /tasks/:/timer",
        }),
      ).toEqual([expect.stringContaining("does not announce field")]);
    });

    test("a user event is one of the person's own channel", () => {
      const named = "POST /tasks/:/shared";
      routes.set(named, {
        type: "none",
        reason: "Named by resource-set.updated and new-notification.",
      });
      expect(
        errorsOf({ kind: "user-event", event: "resource-set.updated" }, named),
      ).toEqual([
        expect.stringContaining("no event of a person's own channel"),
      ]);
      expect(
        errorsOf({ kind: "user-event", event: "new-notification" }, named),
      ).toEqual([]);
    });

    test("a user event is the one the handler declares", () => {
      const timer = "POST /tasks/:/timer";
      expect(
        errorsOf({ kind: "user-event", event: "timers.changed" }, timer),
      ).toEqual([]);
      expect(
        errorsOf({ kind: "user-event", event: "chat-threads.changed" }, timer),
      ).toEqual([expect.stringContaining("does not name the user event")]);
      expect(errorsOf({ kind: "user-event", event: "timers.changed" })).toEqual(
        [expect.stringContaining("does not name the user event")],
      );
    });
  });

  test("the lines of a mutation end with its member", () => {
    const source = `const mutations = {
  open: { resources: ["entity"] },
  save: {
    resources: ["field"],
  },
  close: [
    { route: "/close" },
  ],
};`;
    expect(mutationLines(source, "open")).toEqual([2]);
    expect(mutationLines(source, "save")).toEqual([3, 4, 5]);
    expect(mutationLines(source, "close")).toEqual([6, 7, 8]);
    expect(mutationLines(source, "remove")).toEqual([]);
    expect(() =>
      mutationLines("const mutations = {\n  open: {\n", "open"),
    ).toThrow('The member "open" has no closing line');
  });
});
