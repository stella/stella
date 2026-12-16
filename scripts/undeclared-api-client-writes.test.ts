import { expect, test } from "bun:test";

import { countUndeclaredApiClientWrites } from "./undeclared-api-client-writes";

test("counts undeclared writes through a member or a literal element access", () => {
  const source = `
import { api } from "@/lib/api";
await api.items.post(body);
await api.items["post"](body);
await api.items["get"]();
await api.items[method](body);
`;
  expect(
    countUndeclaredApiClientWrites(source, "apps/web/src/example.ts"),
  ).toBe(2);
});

test("recognises the client under relative and aliased specifiers alike", () => {
  const write = "await api.items.post(body);";
  expect(
    countUndeclaredApiClientWrites(
      `import { api } from "./api";\n${write}`,
      "apps/web/src/lib/example.ts",
    ),
  ).toBe(1);
  expect(
    countUndeclaredApiClientWrites(
      `import { api } from "../lib/api";\n${write}`,
      "apps/web/src/hooks/example.ts",
    ),
  ).toBe(1);
  expect(
    countUndeclaredApiClientWrites(
      `import { api } from "./api";\n${write}`,
      "apps/web/src/lib/errors/example.ts",
    ),
  ).toBe(0);
});

test("recognises explicit capability and app-only write declarations", () => {
  const source = `
import { api } from "@/lib/api";
await invokeCapability("items.create", async (request) => api.items.post(body, request));
await invokeAppOnlyWrite("items.internal.create", async () => api.internal.post(body));
`;
  expect(
    countUndeclaredApiClientWrites(source, "apps/web/src/example.ts"),
  ).toBe(0);
});

const INTERNAL_UI_OWNER = "apps/web/src/lib/api.ts";
const internalUiWrites = `
import { INTERNAL_UI_TRANSPORT_ROUTES } from "@stll/api-contract/internal-ui-transport";
export const mcpConnectorConnection = {
  route: INTERNAL_UI_TRANSPORT_ROUTES.mcpConnectorConnect,
  start: async (slug: string) => api.mcp.connectors({ slug }).connect.post({}),
} as const;
export const chatConnectorReceipt = {
  route: INTERNAL_UI_TRANSPORT_ROUTES.chatConnectorReceipt,
  submit: async ({ threadId, toolCallId, decision }) =>
    api.chat.threads({ threadId }).connectors({ toolCallId }).post({ decision }),
} as const;
`;
const internalUiSource = `
import { createApiClient } from "@stll/api-client";
export const apiClient = createApiClient(baseUrl, options);
export const api = apiClient.v1;
${internalUiWrites}
`;

const invoiceLinkWrites = `
import { INTERNAL_UI_TRANSPORT_ROUTES } from "@stll/api-contract/internal-ui-transport";
export const invoiceLinkView = {
  route: INTERNAL_UI_TRANSPORT_ROUTES.invoiceLinkView,
  open: async (token: string) => apiClient.public["invoice-links"].view.post({ token }, { fetch: { credentials: "omit" } }),
} as const;
export const invoiceLinkDownload = {
  route: INTERNAL_UI_TRANSPORT_ROUTES.invoiceLinkDownload,
  open: async ({ token, file }) => {
    const response = await apiClient.public["invoice-links"].download.post({ token, file }, { fetch: { credentials: "omit" } });
    return response;
  },
} as const;
`;
const invoiceLinkSource = `
import { createApiClient } from "@stll/api-client";
export const apiClient = createApiClient(baseUrl, options);
export const api = apiClient.v1;
${invoiceLinkWrites}
`;

test("only manifest-bound public invoice document transports in the canonical owner are exempt", () => {
  expect(
    countUndeclaredApiClientWrites(invoiceLinkSource, INTERNAL_UI_OWNER),
  ).toBe(0);
  expect(
    countUndeclaredApiClientWrites(
      `import { apiClient } from "@/lib/api";\n${invoiceLinkWrites}`,
      "apps/web/src/lib/another-transport.ts",
    ),
  ).toBe(2);
});

test("public invoice transports cannot change route identity, method, path, body or add another write", () => {
  const mutations = [
    invoiceLinkSource.replace(
      "route: INTERNAL_UI_TRANSPORT_ROUTES.invoiceLinkView",
      "route: INTERNAL_UI_TRANSPORT_ROUTES.invoiceLinkDownload",
    ),
    invoiceLinkSource.replace(
      ".view.post({ token }",
      ".download.post({ token }",
    ),
    invoiceLinkSource.replace(".view.post({ token }", ".view.patch({ token }"),
    invoiceLinkSource.replace(
      ".view.post({ token }",
      ".view.post({ token, extra }",
    ),
    invoiceLinkSource.replace(
      '.public["invoice-links"].view',
      '.public["other-links"].view',
    ),
    invoiceLinkSource.replace(
      "return response;",
      "await apiClient.other.post({ token }); return response;",
    ),
    invoiceLinkSource.replace(
      ".download.post({ token, file }",
      ".download.post({ token, file, extra }",
    ),
  ];
  for (const mutation of mutations) {
    expect(countUndeclaredApiClientWrites(mutation, INTERNAL_UI_OWNER)).toBe(1);
  }
});

const emailUnsubscribeWrites = `
import { INTERNAL_UI_TRANSPORT_ROUTES } from "@stll/api-contract/internal-ui-transport";
export const emailUnsubscribe = {
  route: INTERNAL_UI_TRANSPORT_ROUTES.emailUnsubscribe,
  open: async (token: string, scope: "kind" | "all") => apiClient.public["email-unsubscribe"]({ token }).post({ scope }, { fetch: { credentials: "omit" } }),
} as const;
`;
const emailUnsubscribeSource = `
import { createApiClient } from "@stll/api-client";
export const apiClient = createApiClient(baseUrl, options);
export const api = apiClient.v1;
${emailUnsubscribeWrites}
`;

test("only the manifest-bound email unsubscribe write in the canonical owner is exempt", () => {
  expect(
    countUndeclaredApiClientWrites(emailUnsubscribeSource, INTERNAL_UI_OWNER),
  ).toBe(0);
  expect(
    countUndeclaredApiClientWrites(
      `import { apiClient } from "@/lib/api";\n${emailUnsubscribeWrites}`,
      "apps/web/src/lib/another-transport.ts",
    ),
  ).toBe(1);
  const mutations = [
    emailUnsubscribeSource.replace(
      "route: INTERNAL_UI_TRANSPORT_ROUTES.emailUnsubscribe",
      "route: INTERNAL_UI_TRANSPORT_ROUTES.invoiceLinkView",
    ),
    emailUnsubscribeSource.replace(".post({ scope }", ".patch({ scope }"),
    emailUnsubscribeSource.replace(".post({ scope }", ".post({ scope, extra }"),
    emailUnsubscribeSource.replace(".post({ scope }", ".post({}"),
    emailUnsubscribeSource.replace("({ token })", "({ token, extra })"),
    emailUnsubscribeSource.replace(
      '.public["email-unsubscribe"]',
      '.public["other-unsubscribe"]',
    ),
  ];
  for (const mutation of mutations) {
    expect(countUndeclaredApiClientWrites(mutation, INTERNAL_UI_OWNER)).toBe(1);
  }
});

test("only the two manifest-bound writes in their owning module are exempt", () => {
  expect(
    countUndeclaredApiClientWrites(internalUiSource, INTERNAL_UI_OWNER),
  ).toBe(0);
  expect(
    countUndeclaredApiClientWrites(
      `import { api } from "@/lib/api";\n${internalUiWrites}`,
      "apps/web/src/lib/another-transport.ts",
    ),
  ).toBe(2);
});

test("an altered client initializer cannot make owner writes disappear", () => {
  const aliased = internalUiSource
    .replace(
      'import { createApiClient } from "@stll/api-client";',
      'import { createApiClient as buildClient } from "@stll/api-client";',
    )
    .replace(
      "createApiClient(baseUrl, options)",
      "buildClient(baseUrl, options)",
    );
  expect(countUndeclaredApiClientWrites(aliased, INTERNAL_UI_OWNER)).toBe(2);
});

test("changed route identity, path, method, or client syntax remains counted", () => {
  const mutations = [
    internalUiSource.replace(
      "route: INTERNAL_UI_TRANSPORT_ROUTES.mcpConnectorConnect",
      "route: INTERNAL_UI_TRANSPORT_ROUTES.chatConnectorReceipt",
    ),
    internalUiSource.replace("api.mcp.connectors", "api.mcp.other"),
    internalUiSource.replace(".connect.post({})", ".connect.patch({})"),
    internalUiSource.replace(
      "api.mcp.connectors({ slug })",
      'api.mcp["connectors"]({ slug })',
    ),
    internalUiSource
      .replace(
        "start: async (slug: string) => api.mcp",
        "start: async (slug: string) => { const client = api; return client.mcp",
      )
      .replace(".connect.post({}),", ".connect.post({}); },"),
  ];
  for (const mutation of mutations) {
    expect(countUndeclaredApiClientWrites(mutation, INTERNAL_UI_OWNER)).toBe(1);
  }
});

test("another write, even to the same internal route, remains counted", () => {
  expect(
    countUndeclaredApiClientWrites(
      internalUiSource.replace(
        "api.mcp.connectors({ slug }).connect.post({}),",
        "(await api.mcp.connectors({ slug }).connect.post({}), await api.mcp.connectors({ slug }).connect.post({})),",
      ),
      INTERNAL_UI_OWNER,
    ),
  ).toBe(1);
  expect(
    countUndeclaredApiClientWrites(
      internalUiSource.replace(
        "api.mcp.connectors({ slug }).connect.post({}),",
        "(await api.mcp.connectors({ slug }).connect.post({}), await api.other.post({})),",
      ),
      INTERNAL_UI_OWNER,
    ),
  ).toBe(1);
});
