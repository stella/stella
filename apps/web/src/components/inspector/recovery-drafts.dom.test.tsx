import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { panic } from "better-result";
import { afterAll, afterEach, expect, mock, spyOn, test } from "bun:test";

import { DOCX_MIME_TYPE } from "@stll/api-contract/mime-types";
import { ZipArchive } from "@stll/docx-core/zip";
import { unregisterDomEnvironment } from "@stll/property-testing/dom-environment";

import arabic from "@/i18n/langs/ar.json";
import messages from "@/i18n/langs/en.json";
import type { RecoveryDraft } from "@/lib/workspaces/queries/entity-versions";

GlobalRegistrator.register({ url: "http://localhost:3000" });
Object.assign(import.meta.env, { VITE_API_URL: "http://localhost:3001" });
const { stellaToast } = await import("@stll/ui/toast");
const { cleanup, render, fireEvent, waitFor } =
  await import("@testing-library/react");
const { QueryClient, QueryClientProvider } =
  await import("@tanstack/react-query");
const { IntlProvider } = await import("use-intl");
const { FormattingProvider } = await import("@/i18n/formatting-context");
const { AuthenticatedUserProvider } =
  await import("@/lib/authenticated-user-context");
const { toSafeId } = await import("@/lib/safe-id");
const { roleOptions } = await import("@/lib/auth-queries");
const { RecoveryDrafts } = await import("./recovery-drafts");

const workspaceId = "019a0000-0000-7000-8000-000000000101";
const entityId = "019a0000-0000-7000-8000-000000000102";
const path = `/v1/entities/${workspaceId}/entity/${entityId}/recovery-drafts`;
const user = {
  activeOrganizationId: "organization",
  email: "member@example.test",
  id: "member",
  name: "Rosa Villalba",
  preferredName: null,
  image: null,
  timezoneId: "UTC",
  wordEditShortcut: null,
};
const clients: InstanceType<typeof QueryClient>[] = [];

afterEach(() => {
  cleanup();
  for (const client of clients.splice(0)) {
    client.clear();
  }
  mock.restore();
});

afterAll(async () => await unregisterDomEnvironment());

const mount = (
  role: "member" | "admin",
  reply: (request: Request) => Response,
  locale: "ar" | "en" = "en",
) => {
  const client = new QueryClient();
  clients.push(client);
  client.setQueryData(roleOptions.queryKey, role);
  const calls: string[] = [];
  spyOn(globalThis, "fetch").mockImplementation(
    Object.assign(
      async (
        input: Parameters<typeof globalThis.fetch>[0],
        init?: Parameters<typeof globalThis.fetch>[1],
      ) => {
        const request = new Request(input, init);
        calls.push(`${request.method} ${new URL(request.url).pathname}`);
        return reply(request);
      },
      { preconnect: globalThis.fetch.preconnect },
    ),
  );
  const view = render(
    <IntlProvider
      locale={locale}
      messages={locale === "ar" ? arabic : messages}
      timeZone="UTC"
    >
      <FormattingProvider locale={locale} timeZone="UTC">
        <AuthenticatedUserProvider user={user}>
          <QueryClientProvider client={client}>
            <RecoveryDrafts workspaceId={workspaceId} entityId={entityId} />
          </QueryClientProvider>
        </AuthenticatedUserProvider>
      </FormattingProvider>
    </IntlProvider>,
  );
  return { view, calls, client };
};

test("a member cannot discover drafts and demotion removes the recovery UI", async () => {
  const { calls, client, view } = mount(
    "member",
    () => Response.json({ message: "Forbidden" }, { status: 403 }),
    "ar",
  );
  expect(calls).toEqual([]);
  client.setQueryData(roleOptions.queryKey, "owner");
  await view.findByText(arabic.fileDetail.recoveryDraftsFailed);
  expect(calls).toEqual([`GET ${path}`]);
  client.setQueryData(roleOptions.queryKey, "member");
  await waitFor(() => expect(view.queryByRole("alert") === null).toBe(true));
  expect(calls).toEqual([`GET ${path}`]);
});

test.each(["clean", "hidden text"])(
  "an admin retries a refused draft download, and only the active administrator may save the bytes (%s)",
  async (content) => {
    const zip = new ZipArchive();
    zip.set(
      "word/document.xml",
      '<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body><w:p><w:r><w:t>Option expires in July.</w:t></w:r></w:p></w:body></w:document>',
    );
    if (content === "hidden text") {
      zip.set(
        "word/styles.xml",
        '<w:styles xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:style><w:rPr><w:vanish/></w:rPr></w:style></w:styles>',
      );
    }
    const bytes = await zip.generate({ compression: "store" });
    const draft = {
      id: toSafeId<"desktopEditSession">(
        "019a0000-0000-7000-8000-000000000103",
      ),
      fileName: "Lease option.docx",
      sizeBytes: bytes.byteLength,
      checkpointedAt: "2026-04-04T12:15:00Z",
      expiresAt: "2026-05-04T13:15:00Z",
    } satisfies RecoveryDraft;
    const name = `draft-${draft.id}-${draft.fileName}`;
    const downloads: Blob[] = [];
    const names: string[] = [];
    spyOn(URL, "createObjectURL").mockImplementation((blob) => {
      if (blob instanceof Blob) {
        downloads.push(blob);
      }
      return "blob:draft";
    });
    spyOn(URL, "revokeObjectURL").mockImplementation(() => undefined);
    spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(function (
      this: HTMLAnchorElement,
    ) {
      names.push(this.download);
    });
    const toast = spyOn(stellaToast, "add").mockReturnValue("failure");
    const warning = spyOn(stellaToast, "warning").mockReturnValue("inspection");
    const close = spyOn(stellaToast, "close").mockImplementation(
      () => undefined,
    );
    let refused = true;
    const { calls, view, client } = mount("admin", (request) => {
      if (new URL(request.url).pathname === path) {
        return Response.json({ drafts: [draft] });
      }
      if (refused) {
        return Response.json({ message: "Forbidden" }, { status: 403 });
      }
      return new Response(bytes.buffer, {
        headers: {
          "Content-Type": DOCX_MIME_TYPE,
          "Content-Disposition": `attachment; filename="${name}"`,
        },
      });
    });
    await view.findByText(draft.fileName);
    expect(calls).toEqual([`GET ${path}`]);
    const button = view.getByRole("button", { name: messages.common.download });
    fireEvent.click(button);
    await waitFor(() => {
      expect(toast).toHaveBeenCalled();
      expect(button.getAttribute("aria-busy")).not.toBe("true");
      expect(button.getAttribute("aria-disabled")).not.toBe("true");
      expect(button.hasAttribute("disabled")).toBe(false);
    });
    expect(names).toEqual([]);
    expect(downloads).toEqual([]);
    refused = false;
    fireEvent.click(button);
    if (content === "clean") {
      await waitFor(() => expect(names).toEqual([name]));
      expect(downloads).toHaveLength(1);
      expect(await downloads.at(0)?.arrayBuffer()).toEqual(bytes.buffer);
    } else {
      await waitFor(() => expect(warning).toHaveBeenCalledTimes(1));
      expect(downloads).toEqual([]);
    }
    expect(calls).toEqual([
      `GET ${path}`,
      `GET ${path}/${draft.id}`,
      `GET ${path}/${draft.id}`,
    ]);
    client.setQueryData(roleOptions.queryKey, "member");
    await waitFor(() =>
      expect(view.queryByText(draft.fileName) === null).toBe(true),
    );
    expect(
      view.queryByRole("button", { name: messages.common.download }),
    ).toBeNull();
    if (content === "hidden text") {
      await waitFor(() => expect(close).toHaveBeenCalledWith("inspection"));
      // A click already dispatched to the warning must also fail closed.
      const action = warning.mock.calls.at(0)?.[1];
      if (!action?.action?.onClick) {
        return panic("Missing draft review action");
      }
      const confirmation = render(
        <button type="button" onClick={action.action.onClick}>
          {messages.common.download}
        </button>,
      );
      fireEvent.click(confirmation.getByRole("button"));
      expect(downloads).toEqual([]);
    }
  },
);
