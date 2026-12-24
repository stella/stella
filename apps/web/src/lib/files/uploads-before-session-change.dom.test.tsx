import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { panic } from "better-result";
import { afterAll, afterEach, expect, test } from "bun:test";

import { DOCX_MIME_TYPE } from "@stll/api-contract/mime-types";
import { unregisterDomEnvironment } from "@stll/property-testing/dom-environment";

GlobalRegistrator.register({ url: "http://localhost:3000/" });
Object.assign(import.meta.env, { VITE_API_URL: "http://localhost:3001" });

const { act, cleanup, fireEvent, render, screen } =
  await import("@testing-library/react");
const {
  createMemoryHistory,
  createRootRoute,
  createRoute,
  createRouter,
  RouterProvider,
} = await import("@tanstack/react-router");
const { IntlProvider } = await import("use-intl");
const { settleBeforeSessionChange } = await import("@/hooks/settle-open-work");
const { loadLocaleMessages } = await import("@/i18n/i18n-store");
const { detached } = await import("@/lib/detached");
const { hasActiveUpload } = await import("@/lib/files/active-uploads");
const { sendSellerLogoCommand } =
  await import("@/lib/organization/seller-profiles");
const { useProcuracaoExtraction } =
  await import("@/routes/_protected.contacts/-procuracao-extraction");

const messages = await loadLocaleMessages("en");
const UPLOAD_ID = "00000000-0000-4000-8000-000000000002";
const PROFILE_ID = "00000000-0000-4000-8000-000000000001";

const originalFetch = globalThis.fetch;
afterEach(() => {
  cleanup();
  globalThis.fetch = originalFetch;
});
afterAll(async () => await unregisterDomEnvironment());

const sendLogo = async () => {
  await sendSellerLogoCommand({
    type: "upload",
    id: PROFILE_ID,
    file: new File(["logo"], "logo.png", { type: "image/png" }),
    mimeType: "image/png",
  });
};

const PEOPLE = new File(["people"], "people.docx", { type: DOCX_MIME_TYPE });
const extraction = { ended: Promise.withResolvers<undefined>() };

const Extraction = () => {
  const { extractFile } = useProcuracaoExtraction();
  return (
    <button
      onClick={() => {
        detached(
          extractFile(PEOPLE).finally(() =>
            extraction.ended.resolve(undefined),
          ),
          "test.read-contacts",
        );
      }}
      type="button"
    >
      {messages.common.confirm}
    </button>
  );
};

const extractContacts = async () => {
  extraction.ended = Promise.withResolvers<undefined>();
  const root = createRootRoute();
  const member = createRoute({
    getParentRoute: () => root,
    id: "_protected",
    beforeLoad: () => ({ user: { activeOrganizationId: "org_1" } }),
  });
  const contacts = createRoute({
    getParentRoute: () => member,
    path: "/",
    component: Extraction,
  });
  const router = createRouter({
    routeTree: root.addChildren([member.addChildren([contacts])]),
    history: createMemoryHistory(),
  });
  await router.load();
  render(
    <QueryClientProvider client={new QueryClient()}>
      <IntlProvider locale="en" messages={messages} timeZone="UTC">
        <RouterProvider router={router} />
      </IntlProvider>
    </QueryClientProvider>,
  );
  await act(async () => {
    fireEvent.click(
      screen.getByRole("button", { name: messages.common.confirm }),
    );
    await extraction.ended.promise;
  });
};

// Neither belongs to a matter, whose uploads have their own list.
test.each([
  {
    name: "a seller's logo",
    upload: sendLogo,
    last: "PUT /v1/seller-profiles",
  },
  {
    name: "a file contacts are read from",
    upload: extractContacts,
    last: "POST /v1/contacts/extract-from-procuracao",
  },
])("$name is stored before the session changes", async ({ upload, last }) => {
  const log: string[] = [];
  const stored = Promise.withResolvers<Response>();
  const sending = Promise.withResolvers<undefined>();
  globalThis.fetch = Object.assign(
    async (input: RequestInfo | URL, init?: RequestInit) => {
      const request = new Request(input, init);
      const { host, pathname } = new URL(request.url);
      log.push(`${request.method} ${pathname}`);
      if (host === "storage.example.test") {
        sending.resolve(undefined);
        return await stored.promise;
      }
      return Response.json({
        uploadId: UPLOAD_ID,
        url: "https://storage.example.test/file",
        headers: {},
        outorgantes: [],
        sourceTruncated: false,
      });
    },
    { preconnect: () => undefined },
  );

  const uploading = upload();
  await sending.promise;
  expect(hasActiveUpload()).toBe(true);
  const outcome = settleBeforeSessionChange(async () => {
    log.push("change");
    return await Promise.resolve();
  });
  expect(log.at(-1)).toBe("PUT /file");

  stored.resolve(new Response(null, { status: 200 }));
  await uploading;
  expect(await outcome).toEqual({ type: "ran", result: undefined });
  expect(log.at(-1)).toBe("change");
  expect(log.at(-2) ?? panic("Nothing was sent")).toStartWith(last);
});
