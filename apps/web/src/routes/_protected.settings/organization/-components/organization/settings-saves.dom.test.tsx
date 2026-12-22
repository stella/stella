import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { panic } from "better-result";
import { afterAll, afterEach, expect, mock, spyOn, test } from "bun:test";
import * as v from "valibot";

import { unregisterDomEnvironment } from "@stll/property-testing/dom-environment";
import { parseTimeZoneId } from "@stll/time";

import messages from "@/i18n/langs/en.json";
import type { AuthenticatedUser } from "@/lib/authenticated-user-context";

import type { TimePolicySettings } from "./time-policy.logic";

GlobalRegistrator.register({ url: "http://localhost:3000/settings" });
Object.assign(import.meta.env, { VITE_API_URL: "http://localhost:3001" });

const USER = {
  activeOrganizationId: "org-1",
  email: "member@example.test",
  id: "user-1",
  image: null,
  name: "Member",
  preferredName: null,
  timezoneId: "UTC",
  wordEditShortcut: null,
} satisfies AuthenticatedUser;

const SETTINGS = {
  timeMinimumUnitMinutes: 6,
  timeEditWindowDays: 7,
  timeLockedThroughMonth: "2020-01-31",
  timeNarrativeRequired: true,
  timeZone: parseTimeZoneId("Europe/Prague") ?? panic("Prague is unknown"),
} satisfies TimePolicySettings;

const originalFetch = globalThis.fetch;
const reads: string[] = [];
const writes: string[] = [];
let status = 500;
const denyListSchema = v.object({
  entries: v.array(v.looseObject({ canonical: v.string() })),
});
let denyList: v.InferOutput<typeof denyListSchema>["entries"] = [];
let denyListReply: "sent" | "lost" = "sent";
const reorderSchema = v.object({ orderedIds: v.array(v.string()) });
const DOCUMENT_TYPES = ["Lease", "Pleading", "Will"].map((label, index) => ({
  id: `type-${label}`,
  key: label.toLowerCase(),
  label,
  sortOrder: index,
}));
let documentTypes = DOCUMENT_TYPES;
// Holds each document type write until the test releases it.
let heldWrite: ReturnType<typeof Promise.withResolvers<undefined>> | undefined;
// Holds every read after a list's first one until the test releases it.
let heldRereads:
  ReturnType<typeof Promise.withResolvers<undefined>> | undefined;
const rereads = async (path: string) => {
  if (reads.filter((read) => read === path).length > 1) {
    await heldRereads?.promise;
  }
};
globalThis.fetch = Object.assign(
  async (input: RequestInfo | URL, init?: RequestInit) => {
    const request = new Request(input, init);
    const path = new URL(request.url).pathname;
    if (path.endsWith("/get-session")) {
      return Response.json({
        session: {
          userId: USER.id,
          activeOrganizationId: USER.activeOrganizationId,
        },
        user: USER,
      });
    }
    if (path.endsWith("/get-active-member-role")) {
      return Response.json({ role: "owner" });
    }
    if (path.endsWith("/anonymization-blacklist")) {
      if (request.method === "GET") {
        reads.push(path);
        await rereads(path);
      } else {
        const body = await request.text();
        writes.push(body);
        ({ entries: denyList } = v.parse(denyListSchema, JSON.parse(body)));
        if (denyListReply === "lost") {
          throw new TypeError("Failed to fetch");
        }
      }
      return Response.json({ entries: denyList });
    }
    if (path.startsWith("/v1/organization-settings")) {
      const letterhead = path.endsWith("/letterhead");
      if (request.method === "POST") {
        writes.push(
          letterhead
            ? v.parse(v.string(), (await request.formData()).get("revision"))
            : await request.text(),
        );
        if (status !== 200) {
          return Response.json(
            { code: "refused", message: "Refused" },
            { status },
          );
        }
      } else {
        reads.push(path);
      }
      return Response.json(
        letterhead
          ? { configured: status === 200, revision: String(reads.length) }
          : {
              ...SETTINGS,
              aiInstructionsMaxLength: 500,
              aiInstructions:
                status === 200
                  ? "- [x] Keep citations"
                  : "- [ ] Keep citations",
              timeEditWindowDays: status === 200 ? 8 : 7,
            },
      );
    }
    if (path.startsWith("/v1/document-types")) {
      if (request.method === "GET") {
        reads.push(path);
        await rereads(path);
        return Response.json({ items: documentTypes });
      }
      const body = await request.text();
      writes.push(body);
      await heldWrite?.promise;
      if (status !== 200) {
        return Response.json({ code: "refused", message: "No" }, { status });
      }
      const { orderedIds } = v.parse(reorderSchema, JSON.parse(body));
      documentTypes = orderedIds.map(
        (id) =>
          documentTypes.find((type) => type.id === id) ?? panic("Unknown type"),
      );
      return Response.json({});
    }
    return Response.json(null);
  },
  { preconnect: () => undefined },
);

// The editor's EditContext polyfill wraps these legacy browser commands.
// Toggling a Markdown task exercises the real model without keyboard input.
Object.assign(document, {
  execCommand: () => false,
  queryCommandEnabled: () => false,
  queryCommandState: () => false,
  queryCommandSupported: () => false,
  queryCommandValue: () => "",
});

const { QueryClientProvider, useQuery } = await import("@tanstack/react-query");
const {
  createRootRoute,
  createRouter,
  createMemoryHistory,
  RouterContextProvider,
} = await import("@tanstack/react-router");
const { cleanup, fireEvent, render, waitFor } =
  await import("@testing-library/react");
const { IntlProvider } = await import("use-intl");
const { FormattingProvider } = await import("@/i18n/formatting-context");
const { AuthenticatedUserProvider } =
  await import("@/lib/authenticated-user-context");
const { createAppQueryClient } = await import("@/lib/react-query");
const { roleOptions } = await import("@/lib/auth-queries");
const { sessionOptions } = await import("@/lib/auth-query-options");
const { getAnalytics } = await import("@/lib/analytics/provider");
const { stellaToast } = await import("@stll/ui/toast");
const { setSessionMemberSeen } = await import("@/lib/errors/session-expired");
const { OrganizationInstructionsCard } =
  await import("./organization-instructions-card");
const { TimePolicyCard } = await import("./time-policy-card");
const { OrganizationLetterheadCard } = await import("./letterhead-card");
const { AnonymizationDenyListCard } =
  await import("./anonymization-deny-list-card");
const { DocumentTypesCard } = await import("./document-types-card");
const { documentTypesOptions } = await import("@/lib/knowledge/queries");

afterEach(() => {
  cleanup();
  setSessionMemberSeen(false);
  mock.restore();
  reads.length = 0;
  writes.length = 0;
  status = 500;
  denyList = [];
  denyListReply = "sent";
  heldWrite?.resolve(undefined);
  heldWrite = undefined;
  documentTypes = DOCUMENT_TYPES;
  heldRereads?.resolve(undefined);
  heldRereads = undefined;
});

afterAll(async () => {
  globalThis.fetch = originalFetch;
  await unregisterDomEnvironment();
});

const mount = async (card: React.ReactNode) => {
  const client = createAppQueryClient();
  await client.query(sessionOptions);
  client.setQueryData(roleOptions.queryKey, "owner");
  const router = createRouter({
    routeTree: createRootRoute(),
    history: createMemoryHistory({ initialEntries: ["/"] }),
  });
  const capture = spyOn(getAnalytics(), "captureError").mockImplementation(
    () => undefined,
  );
  const toast = spyOn(stellaToast, "add").mockReturnValue("toast");
  const view = render(
    <RouterContextProvider router={router}>
      <QueryClientProvider client={client}>
        <IntlProvider locale="en" messages={messages} timeZone="UTC">
          <FormattingProvider locale="en" timeZone="UTC">
            <AuthenticatedUserProvider user={USER}>
              {card}
            </AuthenticatedUserProvider>
          </FormattingProvider>
        </IntlProvider>
      </QueryClientProvider>
    </RouterContextProvider>,
  );
  // One refused save, then one accepted save. Only the refusal is reported.
  // `reads` counts what the page and its saves read; no live event arrives.
  const settled = async (expected: { toasts: number; reads: number }) => {
    await waitFor(() => {
      expect(writes).toHaveLength(status === 200 ? 2 : 1);
      expect(client.isMutating()).toBe(0);
      expect(client.isFetching()).toBe(0);
    });
    expect({
      captures: capture.mock.calls.length,
      toasts: toast.mock.calls.length,
      reads: reads.length,
    }).toEqual({ captures: 1, ...expected });
  };
  return { client, view, settled };
};

test("instructions retain the refused draft and refresh once saved", async () => {
  const { view, settled } = await mount(<OrganizationInstructionsCard />);
  const input = await view.findByRole("checkbox");
  fireEvent.click(input);
  const save = () =>
    fireEvent.click(view.getByRole("button", { name: messages.common.save }));
  save();
  await settled({ toasts: 1, reads: 1 });
  await waitFor(() => {
    expect(view.getByRole("checkbox", { checked: true }) === input).toBe(false);
  });
  status = 200;
  save();
  await settled({ toasts: 2, reads: 2 });
  for (const body of writes) {
    expect(JSON.parse(body)).toEqual({
      aiInstructions: "- [x] Keep citations",
    });
  }
});

test("time policy reports a refusal once and retries the retained edit", async () => {
  const { view, settled } = await mount(<TimePolicyCard />);
  const days = async (now: number) =>
    await view.findByRole("spinbutton", {
      name: messages.settings.organization.timePolicy.editWindow,
      value: { now },
    });
  fireEvent.keyDown(await days(7), { key: "ArrowUp" });
  await days(8);
  const save = () =>
    fireEvent.click(
      view.getByRole("button", { name: messages.common.saveChanges }),
    );
  save();
  await settled({ toasts: 0, reads: 1 });
  await waitFor(async () =>
    expect((await days(8)).closest("fieldset")?.disabled).toBe(false),
  );
  status = 200;
  save();
  await settled({ toasts: 1, reads: 2 });
  for (const body of writes) {
    expect(JSON.parse(body)).toEqual({ timeEditWindowDays: 8 });
  }
});

test("a refused letterhead upload reports once and refreshes the revision before retry", async () => {
  status = 400;
  const { view, settled } = await mount(<OrganizationLetterheadCard />);
  const upload = async () => {
    const button = await view.findByRole("button", {
      name: messages.common.chooseFile,
    });
    await waitFor(() =>
      expect(button.getAttribute("aria-disabled")).not.toBe("true"),
    );
    fireEvent.click(button);
    const picker =
      document.querySelector('input[type="file"]') ??
      panic("Missing file chooser");
    fireEvent.change(picker, {
      target: { files: [new File(["doc"], "header.docx")] },
    });
  };
  await upload();
  await settled({ toasts: 1, reads: 2 });
  status = 200;
  await upload();
  await settled({ toasts: 1, reads: 3 });
  expect(writes).toEqual(["1", "2"]);
  await view.findByRole("button", { name: messages.common.letterhead.replace });
});

test("a second term keeps the first while the list is still being read again", async () => {
  heldRereads = Promise.withResolvers();
  const { client, view } = await mount(<AnonymizationDenyListCard />);
  const input = await view.findByPlaceholderText(
    messages.settings.organization.anonymization.addPlaceholder,
  );
  const add = async (term: string, saves: number) => {
    fireEvent.change(input, { target: { value: term } });
    const button = view.getByRole("button", { name: messages.common.add });
    await waitFor(() =>
      expect(button.getAttribute("aria-disabled")).not.toBe("true"),
    );
    fireEvent.click(button);
    await waitFor(() => {
      expect(writes).toHaveLength(saves);
      expect(client.isMutating()).toBe(0);
    });
    await view.findByText(term);
  };
  await add("Falcon", 1);
  // One read after the first save, and it has not answered yet.
  expect(reads).toHaveLength(2);
  await add("Heron", 2);
  heldRereads.resolve(undefined);
  await waitFor(() => expect(client.isFetching()).toBe(0));
  expect(denyList.map(({ canonical }) => canonical)).toEqual([
    "Falcon",
    "Heron",
  ]);
  expect(view.getByText("Falcon")).toBeDefined();
  expect(view.getByText("Heron")).toBeDefined();
});

/** A screen outside settings that offers the types, as the playbook editor does. */
const TypePicker = () => {
  const { data } = useQuery(documentTypesOptions(USER.activeOrganizationId));
  return (
    <output data-testid="type-picker">
      {data?.items.map(({ label }) => label).join(", ")}
    </output>
  );
};

test("a refused order stays as stored, and a saved one shows everywhere after its one read", async () => {
  const { client, view } = await mount(
    <>
      <DocumentTypesCard />
      <TypePicker />
    </>,
  );
  const picker = view.getByTestId("type-picker");
  await waitFor(() => expect(picker.textContent).toBe("Lease, Pleading, Will"));
  const moveFirstDown = async (saves: number) => {
    const actions = view.getAllByRole("button", {
      name: messages.common.actions,
    });
    fireEvent.click(actions.at(0) ?? panic("Missing row actions"));
    fireEvent.click(
      await view.findByRole("menuitem", { name: messages.common.moveDown }),
    );
    await waitFor(() => {
      expect(writes).toHaveLength(saves);
      expect(client.isMutating()).toBe(0);
    });
  };
  await moveFirstDown(1);
  expect(picker.textContent).toBe("Lease, Pleading, Will");
  expect(reads).toHaveLength(1);
  status = 200;
  heldRereads = Promise.withResolvers();
  await moveFirstDown(2);
  await waitFor(() => expect(picker.textContent).toBe("Pleading, Lease, Will"));
  expect(reads).toHaveLength(2);
  // The next move starts from the saved order, not from the one being replaced.
  await moveFirstDown(3);
  heldRereads.resolve(undefined);
  await waitFor(() => expect(client.isFetching()).toBe(0));
  expect(picker.textContent).toBe("Lease, Pleading, Will");
  expect(documentTypes.map(({ label }) => label)).toEqual([
    "Lease",
    "Pleading",
    "Will",
  ]);
});

test("after a lost reply the deny list takes no change until it was read again", async () => {
  denyList = [
    { canonical: "Falcon", label: "person", variants: [], enabled: true },
  ];
  denyListReply = "lost";
  heldRereads = Promise.withResolvers();
  const { client, view } = await mount(<AnonymizationDenyListCard />);
  await view.findByText("Falcon");
  const input = () =>
    view.getByPlaceholderText(
      messages.settings.organization.anonymization.addPlaceholder,
    );
  const remove = () =>
    view
      .getAllByRole("button", {
        name: messages.settings.organization.anonymization.deleteAction,
      })
      .map((button) => button.getAttribute("aria-disabled"));
  fireEvent.change(input(), { target: { value: "Heron" } });
  fireEvent.click(view.getByRole("button", { name: messages.common.add }));
  await waitFor(() => {
    expect(writes).toHaveLength(1);
    expect(client.isMutating()).toBe(0);
  });
  // The term is stored, but this page cannot know that yet.
  expect(input().hasAttribute("disabled")).toBe(true);
  expect(remove()).toEqual(["true"]);
  heldRereads.resolve(undefined);
  await view.findByText("Heron");
  expect(input().hasAttribute("disabled")).toBe(false);
  expect(remove()).not.toContain("true");
  expect(writes).toHaveLength(1);
});

test("a second move made while the first is saving starts from the first", async () => {
  status = 200;
  heldWrite = Promise.withResolvers();
  const { client, view } = await mount(<DocumentTypesCard />);
  const shown = () =>
    view
      .getAllByRole("textbox", {
        name: messages.settings.organization.documentTypes.labelAria,
      })
      .map((field) => (field instanceof HTMLInputElement ? field.value : null));
  const moveDown = async (index: number) => {
    const actions = view.getAllByRole("button", {
      name: messages.common.actions,
    });
    fireEvent.click(actions.at(index) ?? panic("Missing row actions"));
    fireEvent.click(
      await view.findByRole("menuitem", { name: messages.common.moveDown }),
    );
  };
  await view.findAllByRole("button", { name: messages.common.actions });
  await moveDown(0);
  // The new order shows before the server answers.
  await waitFor(() => expect(shown()).toEqual(["Pleading", "Lease", "Will"]));
  await moveDown(1);
  await waitFor(() => expect(shown()).toEqual(["Pleading", "Will", "Lease"]));
  // Saves go out one at a time.
  expect(writes).toHaveLength(1);
  heldWrite.resolve(undefined);
  await waitFor(() => {
    expect(writes).toHaveLength(2);
    expect(client.isMutating()).toBe(0);
    expect(client.isFetching()).toBe(0);
  });
  expect(shown()).toEqual(["Pleading", "Will", "Lease"]);
  expect(documentTypes.map(({ label }) => label)).toEqual([
    "Pleading",
    "Will",
    "Lease",
  ]);
});
