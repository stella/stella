import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { afterAll, afterEach, expect, test } from "bun:test";

import { unregisterDomEnvironment } from "@stll/property-testing/dom-environment";

import messages from "@/i18n/langs/en.json" with { type: "json" };
import type { GroupCommand } from "@/lib/organization/groups";
import type { OrganizationGroup } from "@/lib/organization/queries";
import { toSafeId } from "@/lib/safe-id";

GlobalRegistrator.register({
  url: "http://localhost:3000/settings/organization/members",
});
const { cleanup, fireEvent, render, screen, within, waitFor } =
  await import("@testing-library/react");
const { IntlProvider } = await import("use-intl");
const { TooltipProvider } = await import("@stll/ui/tooltip");
const { KnowhowGroups } = await import("./knowhow-groups");

afterEach(cleanup);
afterAll(async () => {
  await unregisterDomEnvironment();
});

const members = [
  {
    userId: "lucie",
    user: { name: "Lucie Vlčková", email: "lucie@example.com" },
  },
  {
    userId: "karel",
    user: { name: "Karel Horský", email: "karel@example.com" },
  },
];
const group = {
  id: toSafeId<"organizationGroup">("61da9413-02a6-44d8-9d36-244ed8aab222"),
  name: "Litigation committee",
  userIds: ["lucie"],
  description: null,
} satisfies OrganizationGroup;

const renderGroups = (
  commands: GroupCommand[] | null,
  query = "",
  groups: OrganizationGroup[] = [group],
) => {
  const view = (rosterReady: boolean) => (
    <IntlProvider locale="en" messages={messages} timeZone="UTC">
      <TooltipProvider>
        <KnowhowGroups
          groups={groups}
          rosterReady={rosterReady}
          members={members}
          searchField={{ current: null }}
          query={query}
          onClearSearch={() => undefined}
          management={
            commands === null
              ? null
              : {
                  isPending: false,
                  mutate: (command) => {
                    commands.push(command);
                  },
                  mutateAsync: async (command) => {
                    commands.push(command);
                    return { success: true };
                  },
                }
          }
        />
      </TooltipProvider>
    </IntlProvider>
  );
  const ui = render(view(true));
  return {
    setRosterReady: (ready: boolean) => ui.rerender(view(ready)),
    ...within(
      screen.getByRole("region", {
        name: messages.settings.organization.knowhowGroups,
      }),
    ),
  };
};

test("the read-only list shows group names and counts without management actions", () => {
  const section = renderGroups(null);
  expect(section.getByText(group.name)).toBeDefined();
  expect(section.getByText("1 member")).toBeDefined();
  expect(section.queryAllByRole("button")).toHaveLength(0);
});

test("members can be added and removed by user ID after filtering the directory", () => {
  const commands: GroupCommand[] = [];
  const section = renderGroups(commands);
  fireEvent.click(
    section.getByRole("button", { name: messages.common.members }),
  );
  const search = section.getByRole("searchbox");
  fireEvent.change(search, { target: { value: "Zborovský" } });
  const clear = section
    .getAllByRole("button", { name: messages.common.clearSearch })
    .at(-1);
  if (!clear) {
    throw new TypeError("Expected a clear search button");
  }
  fireEvent.click(clear);
  expect(document.activeElement).toBe(search);
  fireEvent.change(search, { target: { value: "HORSKY" } });
  expect(section.queryByText("Lucie Vlčková")).toBeNull();
  fireEvent.click(section.getByRole("checkbox"));
  fireEvent.change(search, { target: { value: "vlcko" } });
  const included = section.getByRole("checkbox");
  expect(included.getAttribute("aria-checked")).toBe("true");
  fireEvent.click(included);
  expect(commands).toEqual([
    { type: "addMember", groupId: group.id, userId: "karel" },
    { type: "removeMember", groupId: group.id, userId: "lucie" },
  ]);
});

test("creating a group trims its name and rejects a blank submission", async () => {
  const commands: GroupCommand[] = [];
  const section = renderGroups(commands);
  fireEvent.click(
    section.getByRole("button", { name: messages.inspector.groups.newGroup }),
  );
  const input = section.getByRole("textbox", {
    name: messages.inspector.groups.name,
  });
  const submit = section.getByRole("button", { name: messages.common.save });
  fireEvent.change(input, { target: { value: "   " } });
  fireEvent.click(submit);
  expect(commands).toHaveLength(0);
  fireEvent.change(input, { target: { value: " Partners " } });
  fireEvent.click(submit);
  await waitFor(() =>
    expect(commands).toEqual([{ type: "create", name: "Partners" }]),
  );
});

test("renaming targets the selected group", async () => {
  const commands: GroupCommand[] = [];
  const section = renderGroups(commands);
  fireEvent.click(
    section.getByRole("button", { name: messages.common.actions }),
  );
  fireEvent.click(
    await screen.findByRole("menuitem", { name: messages.common.rename }),
  );
  const input = await section.findByRole("textbox", {
    name: messages.inspector.groups.name,
  });
  fireEvent.change(input, { target: { value: "Employment law" } });
  fireEvent.click(section.getByRole("button", { name: messages.common.save }));
  await waitFor(() =>
    expect(commands).toEqual([
      { type: "rename", groupId: group.id, name: "Employment law" },
    ]),
  );
});

test("deletion requires the selected group's name", async () => {
  const commands: GroupCommand[] = [];
  const section = renderGroups(commands);
  fireEvent.click(
    section.getByRole("button", { name: messages.common.actions }),
  );
  fireEvent.click(
    await screen.findByRole("menuitem", { name: messages.common.delete }),
  );
  const dialog = within(await screen.findByRole("alertdialog"));
  const confirm = dialog.getByRole("button", { name: messages.common.delete });
  fireEvent.click(confirm);
  expect(commands).toHaveLength(0);
  fireEvent.change(dialog.getByRole("textbox"), {
    target: { value: group.name },
  });
  fireEvent.click(confirm);
  await waitFor(() =>
    expect(commands).toEqual([{ type: "delete", groupId: group.id }]),
  );
});

test("a group search miss offers to clear the directory search", () => {
  const section = renderGroups(null, "Advisory");
  expect(
    section.getByRole("button", { name: messages.common.clearSearch }),
  ).toBeDefined();
  expect(
    section.queryByText(messages.settings.organization.knowhowGroupsEmpty),
  ).toBeNull();
});

test("a second click while a successful add refreshes the roster does not resend it", () => {
  const commands: GroupCommand[] = [];
  const section = renderGroups(commands);
  fireEvent.click(
    section.getByRole("button", { name: messages.common.members }),
  );
  const checkbox = section.getByRole("checkbox", { name: /Karel/u });
  fireEvent.click(checkbox);
  // The write has settled but the query still holds the old roster.
  section.setRosterReady(false);
  fireEvent.click(checkbox);
  expect(commands).toEqual([
    { type: "addMember", groupId: group.id, userId: "karel" },
  ]);
});

test("an empty group directory opens creation directly from its heading", () => {
  const section = renderGroups([], "", []);
  expect(section.queryByRole("list")).toBeNull();
  expect(
    section.queryByText(messages.settings.organization.knowhowGroupsEmpty),
  ).toBeNull();
  fireEvent.click(
    section.getByRole("button", { name: messages.inspector.groups.newGroup }),
  );
  expect(section.getByRole("textbox")).toBeTruthy();
});

test("there is no empty heading when groups are read-only and empty", () => {
  render(
    <IntlProvider locale="en" messages={messages} timeZone="UTC">
      <KnowhowGroups
        groups={[]}
        rosterReady
        members={members}
        searchField={{ current: null }}
        query=""
        onClearSearch={() => undefined}
        management={null}
      />
    </IntlProvider>,
  );
  expect(screen.queryByRole("heading")).toBeNull();
});
