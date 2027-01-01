import { useState } from "react";

import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { panic } from "better-result";
import { afterAll, afterEach, expect, mock, spyOn, test } from "bun:test";
import * as v from "valibot";

import { unregisterDomEnvironment } from "@stll/property-testing/dom-environment";
import { parseTimeZoneId } from "@stll/time";

import { pressWhenEnabled } from "@/__fixtures__/disabled-control";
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
const denyListChangeSchema = v.strictObject({
  add: v.array(v.looseObject({ canonical: v.string() })),
  remove: v.array(v.string()),
});
let denyList: v.InferOutput<typeof denyListChangeSchema>["add"] = [];
let denyListReply: "sent" | "lost" = "sent";
const reorderSchema = v.object({
  expectedOrder: v.string(),
  orderedIds: v.array(v.string()),
});
const DOCUMENT_TYPES = ["Lease", "Pleading", "Will"].map((label, index) => ({
  id: `type-${label}`,
  key: label.toLowerCase(),
  label,
  sortOrder: index,
}));
let documentTypes = DOCUMENT_TYPES;
let refusedMove = 0;
let heldReply: ReturnType<typeof Promise.withResolvers<undefined>> | undefined;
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
        return Response.json({ entries: denyList });
      }
      const body = await request.text();
      writes.push(body);
      const change = v.parse(denyListChangeSchema, JSON.parse(body));
      const kept = denyList.filter(
        ({ canonical }) => !change.remove.includes(canonical),
      );
      const added = change.add.filter(({ canonical }) =>
        kept.every((entry) => entry.canonical !== canonical),
      );
      const removed = denyList.length - kept.length;
      denyList = [...kept, ...added];
      if (denyListReply === "lost") {
        throw new TypeError("Failed to fetch");
      }
      return Response.json({
        added: added.length,
        removed,
        skipped: change.add.length - added.length,
        total: denyList.length,
      });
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
      if (status !== 200 || writes.length === refusedMove) {
        return Response.json(
          { code: "refused", message: "No" },
          { status: status === 200 ? 500 : status },
        );
      }
      const { orderedIds, expectedOrder } = v.parse(
        reorderSchema,
        JSON.parse(body),
      );
      if (expectedOrder !== documentTypes.map(({ id }) => id).join(",")) {
        return Response.json(
          { code: "version_conflict", message: "Order changed" },
          { status: 409 },
        );
      }
      documentTypes = orderedIds.map(
        (id) =>
          documentTypes.find((type) => type.id === id) ?? panic("Unknown type"),
      );
      await heldReply?.promise;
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
const { cleanup, fireEvent, render, waitFor, within } =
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
const { OrganizationInstructionsCard } =
  await import("./organization-instructions-card");
const { TimePolicyCard } = await import("./time-policy-card");
const { OrganizationLetterheadRow } =
  await import("@/components/letterhead/organization-letterhead-row");
const { AnonymizationDenyListCard } =
  await import("./anonymization-deny-list-card");
const { DocumentTypesCard } = await import("./document-types-card");
const { documentTypesOptions } = await import("@/lib/knowledge/queries");

afterEach(() => {
  cleanup();
  mock.restore();
  reads.length = 0;
  writes.length = 0;
  status = 500;
  denyList = [];
  denyListReply = "sent";
  heldWrite?.resolve(undefined);
  heldWrite = undefined;
  documentTypes = DOCUMENT_TYPES;
  refusedMove = 0;
  heldReply?.resolve(undefined);
  heldReply = undefined;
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
  return { client, view, settled, toast };
};

test("instructions retain the refused draft and refresh once saved", async () => {
  const { view, settled } = await mount(<OrganizationInstructionsCard />);
  fireEvent.click(
    await view.findByRole("button", {
      name: new RegExp(`${messages.organization.aiInstructions.title} .+`, "u"),
    }),
  );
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
  const { view, settled } = await mount(<OrganizationLetterheadRow />);
  const upload = async () => {
    await pressWhenEnabled(() =>
      view.getByRole("button", {
        name: messages.common.chooseFile,
      }),
    );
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
  const actions = await view.findByRole("button", {
    name: messages.common.actions,
  });
  fireEvent.keyDown(actions, { key: "ArrowDown", code: "ArrowDown" });
  await view.findByRole("menuitem", {
    name: messages.common.letterhead.replace,
  });
});

const DENY_LIST_MESSAGES = messages.settings.organization.anonymization;

/** The deny list on a page a person can leave and come back to. */
const DenyListPage = () => {
  const [visit, setVisit] = useState(0);
  return (
    <>
      <button
        data-testid="revisit"
        onClick={() => setVisit(visit + 1)}
        type="button"
      />
      <AnonymizationDenyListCard key={visit} />
    </>
  );
};

const mountDenyList = async (terms: readonly string[]) => {
  denyList = terms.map((canonical) => ({
    canonical,
    label: "person",
    variants: [],
    enabled: true,
  }));
  const mounted = await mount(<DenyListPage />);
  const { client, view } = mounted;
  for (const term of terms) {
    await view.findByText(term);
  }
  const saved = async (saves: number) =>
    await waitFor(() => {
      expect(writes).toHaveLength(saves);
      expect(client.isMutating()).toBe(0);
    });
  const add = async (term: string, saves: number) => {
    fireEvent.change(
      view.getByPlaceholderText(DENY_LIST_MESSAGES.addPlaceholder),
      {
        target: { value: term },
      },
    );
    await pressWhenEnabled(() =>
      view.getByRole("button", { name: messages.common.add }),
    );
    await saved(saves);
  };
  return { ...mounted, add, saved };
};

const storedTerms = () => denyList.map(({ canonical }) => canonical);

test("a term added after a lost reply and a return to the page keeps the earlier one", async () => {
  denyListReply = "lost";
  heldRereads = Promise.withResolvers();
  const { client, view, add } = await mountDenyList(["Falcon"]);
  await add("Heron", 1);
  // Stored, but the page has not read it back and forgets that it asked.
  fireEvent.click(view.getByTestId("revisit"));
  expect(view.queryByText("Heron")).toBeNull();
  denyListReply = "sent";
  await add("Osprey", 2);
  heldRereads.resolve(undefined);
  await waitFor(() => expect(client.isFetching()).toBe(0));
  expect(storedTerms()).toEqual(["Falcon", "Heron", "Osprey"]);
  for (const term of storedTerms()) {
    expect(view.getByText(term)).toBeDefined();
  }
  expect(JSON.parse(writes.at(1) ?? "")).toEqual({
    add: [{ canonical: "Osprey", label: "misc" }],
    remove: [],
  });
});

test("an import keeps a term added while its file was being read", async () => {
  const { client, view, add, saved } = await mountDenyList(["Falcon"]);
  const contents = Promise.withResolvers<string>();
  fireEvent.click(view.getByRole("button", { name: messages.common.import }));
  fireEvent.change(
    document.querySelector('input[type="file"]') ??
      panic("Missing file chooser"),
    {
      target: {
        files: [
          Object.assign(new File([""], "terms.txt"), {
            text: async () => await contents.promise,
          }),
        ],
      },
    },
  );
  await add("Heron", 1);
  contents.resolve("Falcon\nOsprey\nosprey");
  await saved(2);
  await waitFor(() => expect(client.isFetching()).toBe(0));
  expect(storedTerms()).toEqual(["Falcon", "Heron", "Osprey"]);
  // The file's own terms and nothing the page had listed.
  expect(JSON.parse(writes.at(1) ?? "")).toEqual({
    add: ["Falcon", "Osprey"].map((canonical) => ({
      canonical,
      label: "misc",
    })),
    remove: [],
  });
});

test("a removal names its own term and leaves one added elsewhere", async () => {
  const { client, view, saved } = await mountDenyList(["Falcon"]);
  // Another administrator adds a term this page has not read.
  denyList = [
    ...denyList,
    { canonical: "Heron", label: "person", variants: [], enabled: true },
  ];
  fireEvent.click(
    view.getByRole("button", { name: DENY_LIST_MESSAGES.deleteAction }),
  );
  const question = await view.findByRole("alertdialog", {
    name: DENY_LIST_MESSAGES.deleteTitle.replace("{value}", () => "Falcon"),
  });
  fireEvent.click(
    within(question).getByRole("button", {
      name: DENY_LIST_MESSAGES.deleteAction,
    }),
  );
  await saved(1);
  await waitFor(() => expect(client.isFetching()).toBe(0));
  expect(JSON.parse(writes.at(0) ?? "")).toEqual({
    add: [],
    remove: ["Falcon"],
  });
  expect(storedTerms()).toEqual(["Heron"]);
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
    const grips = view.getAllByRole("button", {
      name: (name) =>
        name.startsWith(messages.settings.organization.documentTypes.reorder),
    });
    fireEvent.click(grips.at(0) ?? panic("Missing reorder handle"));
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
    const grips = view.getAllByRole("button", {
      name: (name) =>
        name.startsWith(messages.settings.organization.documentTypes.reorder),
    });
    fireEvent.click(grips.at(index) ?? panic("Missing reorder handle"));
    fireEvent.click(
      await view.findByRole("menuitem", { name: messages.common.moveDown }),
    );
  };
  await view.findAllByRole("button", {
    name: (name) =>
      name.startsWith(messages.settings.organization.documentTypes.reorder),
  });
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
  expect(
    writes.map(
      (body) => v.parse(reorderSchema, JSON.parse(body)).expectedOrder,
    ),
  ).toEqual([
    "type-Lease,type-Pleading,type-Will",
    "type-Pleading,type-Lease,type-Will",
  ]);
  expect(shown()).toEqual(["Pleading", "Will", "Lease"]);
  expect(documentTypes.map(({ label }) => label)).toEqual([
    "Pleading",
    "Will",
    "Lease",
  ]);
});

test("a second move after a refusal changes only the row moved from the last saved order", async () => {
  status = 200;
  refusedMove = 1;
  heldWrite = Promise.withResolvers();
  const { client, view } = await mount(<DocumentTypesCard />);
  const grip = async (index: number) =>
    (
      await view.findAllByRole("button", {
        name: (name) =>
          name.startsWith(messages.settings.organization.documentTypes.reorder),
      })
    ).at(index) ?? panic("Missing grip");
  fireEvent.keyDown(await grip(0), { key: "ArrowDown" });
  await waitFor(() => expect(writes).toHaveLength(1));
  // Pleading, Lease, Will. Move Will before Lease. Only this move succeeds.
  fireEvent.keyDown(await grip(2), { key: "ArrowUp" });
  heldWrite.resolve(undefined);
  await waitFor(() => {
    expect(writes).toHaveLength(2);
    expect(client.isMutating()).toBe(0);
    expect(client.isFetching()).toBe(0);
  });
  expect(
    writes.map(
      (body) => v.parse(reorderSchema, JSON.parse(body)).expectedOrder,
    ),
  ).toEqual([
    "type-Lease,type-Pleading,type-Will",
    "type-Lease,type-Pleading,type-Will",
  ]);
  expect(view.getByText("Will: position 1 of 3")).toBeDefined();
  expect(view.queryByText("Lease: position 2 of 3")).toBeNull();
  expect(documentTypes.map(({ label }) => label)).toEqual([
    "Will",
    "Lease",
    "Pleading",
  ]);
});

test.each([1, 2])(
  "a refused first save cannot reverse or replay a queued move from row %i",
  async (row) => {
    status = 200;
    refusedMove = 1;
    heldWrite = Promise.withResolvers();
    const { client, view } = await mount(<DocumentTypesCard />);
    const grip = async (index: number) =>
      (
        await view.findAllByRole("button", {
          name: (name) =>
            name.startsWith(
              messages.settings.organization.documentTypes.reorder,
            ),
        })
      ).at(index) ?? panic("Missing grip");
    fireEvent.keyDown(await grip(0), { key: "ArrowDown" });
    await waitFor(() => expect(writes).toHaveLength(1));
    fireEvent.keyDown(await grip(row), { key: "ArrowUp" });
    if (row === 2) {
      // The optimistic rows read Pleading, Will, Lease. Pleading goes down.
      fireEvent.keyDown(await grip(0), { key: "ArrowDown" });
    }
    heldWrite.resolve(undefined);
    await waitFor(() => {
      expect(client.isMutating()).toBe(0);
      expect(client.isFetching()).toBe(0);
    });
    expect(writes).toHaveLength(row);
    expect(documentTypes.map(({ label }) => label)).toEqual(
      row === 1 ? ["Lease", "Pleading", "Will"] : ["Will", "Lease", "Pleading"],
    );
    expect(view.queryByText("Lease: position 1 of 3")).toBeNull();
    expect(view.queryByText("Pleading: position 2 of 3")).toBeNull();
  },
);

test.each(["insert", "reorder", "restore", "move-again"])(
  "an intervening %s is preserved when a save reply arrives late",
  async (change) => {
    status = 200;
    heldReply = Promise.withResolvers();
    const { client, view } = await mount(
      <>
        <DocumentTypesCard />
        <TypePicker />
      </>,
    );
    const picker = view.getByTestId("type-picker");
    const grips = async () =>
      await view.findAllByRole("button", {
        name: (name) =>
          name.startsWith(messages.settings.organization.documentTypes.reorder),
      });
    fireEvent.keyDown((await grips()).at(0) ?? panic("Missing first row"), {
      key: "ArrowDown",
    });
    await waitFor(() =>
      expect(documentTypes.map((type) => type.label)).toEqual([
        "Pleading",
        "Lease",
        "Will",
      ]),
    );
    if (change === "insert") {
      documentTypes = [
        ...documentTypes,
        { id: "type-Deed", key: "deed", label: "Deed", sortOrder: 3 },
      ];
    } else if (change === "restore") {
      documentTypes = DOCUMENT_TYPES;
    } else if (change === "move-again") {
      documentTypes = [
        ...documentTypes.slice(0, 1),
        ...documentTypes.slice(1).toReversed(),
      ];
    } else {
      documentTypes = documentTypes.toReversed();
    }
    await client.invalidateQueries(
      documentTypesOptions(USER.activeOrganizationId),
    );
    await waitFor(() =>
      expect(picker.textContent).toBe(
        documentTypes.map((type) => type.label).join(", "),
      ),
    );
    heldRereads = Promise.withResolvers();
    if (change === "insert") {
      fireEvent.keyDown(
        (await grips()).at(3) ?? panic("Missing inserted row"),
        { key: "ArrowUp" },
      );
    }
    if (change === "move-again") {
      fireEvent.keyDown((await grips()).at(1) ?? panic("Missing Will"), {
        key: "ArrowDown",
      });
    }
    heldReply.resolve(undefined);
    await waitFor(() => expect(client.isMutating()).toBe(0));
    if (change === "insert") {
      expect(writes).toHaveLength(2);
      expect(picker.textContent).toBe("Pleading, Lease, Deed, Will");
      expect(documentTypes.map((type) => type.label)).toEqual([
        "Pleading",
        "Lease",
        "Deed",
        "Will",
      ]);
    } else if (change === "restore") {
      expect(picker.textContent).toBe("Lease, Pleading, Will");
      expect(view.queryByText("Lease: position 2 of 3")).toBeNull();
    } else if (change === "move-again") {
      expect(writes).toHaveLength(2);
      expect(picker.textContent).toBe("Pleading, Lease, Will");
      expect(documentTypes.map((type) => type.label)).toEqual([
        "Pleading",
        "Lease",
        "Will",
      ]);
    } else {
      expect(picker.textContent).toBe("Will, Lease, Pleading");
      expect(view.queryByText("Lease: position 2 of 3")).toBeNull();
    }
    heldRereads.resolve(undefined);
    await waitFor(() => expect(client.isFetching()).toBe(0));
  },
);

test("a read before the first write commits does not discard a queued undo", async () => {
  status = 200;
  heldWrite = Promise.withResolvers();
  const { client, view } = await mount(<DocumentTypesCard />);
  const grips = async () =>
    await view.findAllByRole("button", {
      name: (name) =>
        name.startsWith(messages.settings.organization.documentTypes.reorder),
    });
  fireEvent.keyDown((await grips()).at(0) ?? panic("Missing first row"), {
    key: "ArrowDown",
  });
  await waitFor(() => expect(writes).toHaveLength(1));
  await client.invalidateQueries(
    documentTypesOptions(USER.activeOrganizationId),
  );
  fireEvent.keyDown((await grips()).at(1) ?? panic("Missing second row"), {
    key: "ArrowUp",
  });
  heldWrite.resolve(undefined);
  await waitFor(() => {
    expect(client.isMutating()).toBe(0);
    expect(client.isFetching()).toBe(0);
  });
  expect(writes).toHaveLength(2);
  expect(documentTypes.map((type) => type.label)).toEqual([
    "Lease",
    "Pleading",
    "Will",
  ]);
});

test("another editor's order is shown with one notice and no retry", async () => {
  status = 200;
  heldWrite = Promise.withResolvers();
  const { client, view, toast } = await mount(<DocumentTypesCard />);
  const grips = await view.findAllByRole("button", {
    name: (name) =>
      name.startsWith(messages.settings.organization.documentTypes.reorder),
  });
  fireEvent.keyDown(grips.at(0) ?? panic("Missing first row"), {
    key: "ArrowDown",
  });
  await waitFor(() => expect(writes).toHaveLength(1));
  documentTypes = DOCUMENT_TYPES.toReversed();
  heldWrite.resolve(undefined);
  await waitFor(() => {
    expect(client.isMutating()).toBe(0);
    expect(client.isFetching()).toBe(0);
  });
  expect(writes).toHaveLength(1);
  expect(reads).toHaveLength(2);
  expect(toast).toHaveBeenCalledTimes(1);
  expect(toast).toHaveBeenCalledWith(
    expect.objectContaining({
      type: "error",
      title: messages.settings.organization.documentTypes.orderChanged,
    }),
  );
  const names = view.getAllByRole("textbox", {
    name: messages.settings.organization.documentTypes.labelAria,
  });
  expect(
    names.map((field) =>
      field instanceof HTMLInputElement ? field.value : null,
    ),
  ).toEqual(["Will", "Pleading", "Lease"]);
});
