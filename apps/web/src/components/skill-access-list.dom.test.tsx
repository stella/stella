import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { afterAll, afterEach, expect, test } from "bun:test";

import { unregisterDomEnvironment } from "@stll/property-testing/dom-environment";

import messages from "@/i18n/langs/en.json" with { type: "json" };
import type {
  GrantCommand,
  GrantTarget,
  ListedGrant,
  SkillGrant,
} from "@/lib/knowledge/skill-access";
import { toSafeId } from "@/lib/safe-id";

GlobalRegistrator.register({ url: "http://localhost:3000/" });
const { act, cleanup, fireEvent, render, screen, waitFor } =
  await import("@testing-library/react");
const { IntlProvider } = await import("use-intl");
const { TooltipProvider } = await import("@stll/ui/tooltip");
const { SkillAccessList } = await import("./skill-access-list");

afterEach(cleanup);
afterAll(async () => await unregisterDomEnvironment());

const labels = messages.knowledge.agentSkills;
const skillId = toSafeId<"agentSkill">("61da9413-02a6-44d8-9d36-244ed8aab222");
const groupId = toSafeId<"organizationGroup">(
  "dea99010-c239-4bd0-89df-cfac1ba1f570",
);
const group = {
  skillId,
  granteeType: "group",
  granteeGroupId: groupId,
  granteeUserId: null,
} satisfies GrantTarget;
const organization = {
  skillId,
  granteeType: "organization",
  granteeGroupId: null,
  granteeUserId: null,
} satisfies GrantTarget;
const person = {
  skillId,
  granteeType: "user",
  granteeGroupId: null,
  granteeUserId: "lucie",
} satisfies GrantTarget;
const all = { ...group, skillId: null };
const groupName = "Litigation committee";
const skillName = "Draft an appeal";

const mount = ({
  grants,
  mode = "skill",
  canAdmin = true,
  staged = false,
  implicitAdmin = false,
  organizationManager = false,
  currentUserId,
  resolution,
}: {
  resolution?: Parameters<typeof SkillAccessList>[0]["resolution"];
  grants: (SkillGrant &
    Partial<Pick<ListedGrant, "granteeName" | "skillName">>)[];
  mode?: "group" | "skill";
  canAdmin?: boolean;
  staged?: boolean;
  implicitAdmin?: boolean;
  organizationManager?: boolean;
  currentUserId?: string;
}) => {
  const commands: GrantCommand[] = [];
  render(
    <IntlProvider locale="en" messages={messages} timeZone="UTC">
      <TooltipProvider>
        <SkillAccessList
          resolution={resolution}
          mode={mode}
          {...(currentUserId ? { currentUserId } : {})}
          groups={[{ id: groupId, name: groupName, userIds: ["lucie"] }]}
          grants={grants.map((grant) => ({
            granteeName: null,
            skillName: null,
            ...grant,
          }))}
          options={
            mode === "skill"
              ? [
                  {
                    target: organization,
                    name: messages.knowledge.skills.form.scopeTeam,
                  },
                  { target: group, name: groupName },
                  {
                    target: person,
                    implicitAdmin,
                    name: "Lucie Vlčková",
                    description: "lucie@advokati.example",
                  },
                ]
              : [
                  { target: all, name: labels.accessAll },
                  { target: group, name: skillName },
                ]
          }
          management={
            canAdmin
              ? {
                  pending: false,
                  staged,
                  organizationManager,
                  write: (command) => {
                    commands.push(command);
                  },
                }
              : null
          }
        />
      </TooltipProvider>
    </IntlProvider>,
  );
  return commands;
};

test("a viewer sees grants without controls to change them", () => {
  mount({
    canAdmin: false,
    grants: [
      { ...group, tier: "edit" },
      { ...person, tier: "admin" },
    ],
  });
  expect(screen.getByText(groupName)).toBeDefined();
  expect(screen.getByText(messages.organization.roles.admin)).toBeDefined();
  expect(screen.getByText(labels.accessEdit)).toBeDefined();
  expect(screen.queryAllByRole("combobox")).toHaveLength(0);
  expect(screen.queryAllByRole("button")).toHaveLength(0);
});

test("a stronger group grant is shown beside the person's direct level", () => {
  mount({
    grants: [
      { ...person, tier: "edit" },
      { ...group, tier: "admin" },
    ],
  });
  const control = screen.getByRole("combobox", { name: "Lucie Vlčková" });
  expect(control.textContent).toContain(messages.organization.roles.admin);
  expect(
    screen.getByText("Through Litigation committee. Own access: Can edit."),
  ).toBeDefined();
});

test("an inherited tier stays read-only beside an editable direct grant", async () => {
  const commands = mount({
    grants: [
      { ...all, tier: "view" },
      { ...group, tier: "edit" },
    ],
  });
  expect(screen.getByText(labels.accessInherited)).toBeDefined();
  const select = screen.getByRole("combobox", { name: groupName });
  await act(async () => {
    fireEvent.mouseDown(select, { button: 0 });
  });
  const option = await screen.findByRole("option", {
    name: messages.organization.roles.admin,
  });
  await act(async () => {
    fireEvent.pointerDown(option, { button: 0, pointerType: "mouse" });
    fireEvent.pointerUp(option, { button: 0, pointerType: "mouse" });
    fireEvent.click(option, { button: 0, detail: 1 });
  });
  fireEvent.click(screen.getByRole("button", { name: `Remove ${groupName}` }));
  expect(commands).toEqual([
    { type: "set", grant: { ...group, tier: "admin" } },
    { type: "remove", target: group },
  ]);
});

const pick = async (label: string, search: string) => {
  const field = screen.getByRole("combobox", { name: label });
  await act(async () => {
    field.focus();
    fireEvent.input(field, {
      target: { value: search },
      inputType: "insertText",
    });
  });
  await waitFor(() => expect(screen.queryAllByRole("option").length).toBe(1));
  await act(async () => {
    fireEvent.keyDown(field, { key: "ArrowDown" });
  });
  await act(async () => {
    fireEvent.keyDown(field, { key: "Enter" });
  });
};
test("sharing starts a person at Can see without a second Add step", async () => {
  const commands = mount({ grants: [], staged: true });
  await pick(labels.accessAdd, "@advokati");
  expect(commands).toEqual([
    { type: "set", grant: { ...person, tier: "view" } },
  ]);
  expect(
    screen.queryByRole("button", { name: messages.common.add }),
  ).toBeNull();
});
test("the sharing menu shows effective access and edits the direct level", async () => {
  const commands = mount({
    staged: true,
    grants: [
      { ...group, tier: "admin" },
      { ...person, tier: "edit" },
    ],
  });
  const trigger = screen.getByRole("button", { name: "Lucie Vlčková" });
  expect(trigger.textContent).toContain(messages.organization.roles.admin);
  fireEvent.click(trigger);
  const option = await screen.findByRole("menuitemradio", {
    name: /Can edit/u,
  });
  expect(option.getAttribute("aria-checked")).toBe("true");
  fireEvent.click(
    screen.getByRole("menuitem", { name: messages.common.removeAccess }),
  );
  expect(commands).toEqual([{ type: "remove", target: person }]);
});
test("the current person comes before a group with the same level", () => {
  mount({
    currentUserId: "lucie",
    staged: true,
    grants: [
      { ...group, tier: "admin" },
      { ...person, tier: "admin" },
    ],
  });
  expect(screen.getAllByRole("listitem").at(0)?.textContent).toContain(
    "Lucie Vlčková",
  );
});

test("each changed recipient has separate choices, including removal", () => {
  const choices: string[] = [];
  mount({
    grants: [],
    resolution: {
      projected: [{ ...all, tier: "admin" }],
      conflicts: [
        {
          change: { ...person, previous: "view", tier: null },
          current: "edit",
          name: null,
        },
        {
          change: { ...group, previous: "admin", tier: "edit" },
          current: "view",
          name: null,
        },
      ],
      choose: (item, choice) => {
        choices.push(`${item.change.granteeType} ${choice}`);
      },
    },
  });
  expect(screen.getAllByRole("listitem")).toHaveLength(2);
  expect(screen.getByText("lucie@advokati.example")).toBeDefined();
  expect(
    screen.getByText(/Admin also applies through All skills/u),
  ).toBeDefined();
  expect(
    screen.getByText(/Admin also applies through Litigation committee/u),
  ).toBeDefined();
  fireEvent.click(
    screen.getByRole("button", { name: messages.common.removeAccess }),
  );
  fireEvent.click(screen.getByRole("button", { name: "Leave Can see" }));
  expect(choices).toEqual(["user mine", "group current"]);
});

test("matching direct and inherited levels need no explanation", () => {
  mount({
    staged: true,
    implicitAdmin: true,
    organizationManager: true,
    grants: [{ ...person, tier: "admin" }],
  });
  expect(screen.queryByText(/Own access:/u)).toBeNull();
  expect(
    screen.getByRole("button", { name: "Lucie Vlčková" }).textContent,
  ).toContain(messages.organization.roles.admin);
});

test("a manager keeps implicit Admin when the explicit grant is removed", async () => {
  const commands = mount({
    staged: true,
    implicitAdmin: true,
    organizationManager: true,
    grants: [{ ...person, tier: "edit" }],
  });
  const trigger = screen.getByRole("button", { name: "Lucie Vlčková" });
  expect(trigger.textContent).toContain(messages.organization.roles.admin);
  fireEvent.click(trigger);
  const option = await screen.findByRole("menuitemradio", {
    name: /Can edit/u,
  });
  expect(option.getAttribute("aria-checked")).toBe("true");
  fireEvent.click(
    screen.getByRole("menuitem", { name: messages.common.removeAccess }),
  );
  expect(commands).toEqual([{ type: "remove", target: person }]);
});
const add = async (label: string, search: string) => {
  await pick(label, search);
  fireEvent.click(screen.getByRole("button", { name: messages.common.add }));
};

test("a direct grant can be added by email and the organization grant can be removed", async () => {
  const commands = mount({ grants: [{ ...organization, tier: "view" }] });
  await add(labels.accessAdd, "@advokati");
  fireEvent.click(
    screen.getByRole("button", {
      name: `Remove ${messages.knowledge.skills.form.scopeTeam}`,
    }),
  );
  expect(commands).toEqual([
    { type: "set", grant: { ...person, tier: "view" } },
    { type: "remove", target: organization },
  ]);
});

test("a group can have an all-skills tier and a higher tier for one chosen skill", async () => {
  const commands = mount({
    mode: "group",
    grants: [{ ...group, tier: "admin" }],
  });
  await add(labels.accessChoose, labels.accessAll);
  expect(commands).toEqual([{ type: "set", grant: { ...all, tier: "view" } }]);
});

test("a group lists its grant on all skills before those on single skills", () => {
  mount({
    mode: "group",
    grants: [
      { ...group, tier: "admin" },
      { ...all, tier: "view" },
    ],
  });
  const rows = screen
    .getAllByRole("listitem")
    .map(({ textContent }) => textContent);
  expect(rows).toHaveLength(2);
  expect(rows[0]).toContain(labels.accessAll);
  expect(rows[1]).toContain(skillName);
});

test("a group grant remains manageable before its skill picker page loads", () => {
  const other = {
    ...group,
    skillId: toSafeId<"agentSkill">("61da9413-02a6-44d8-9d36-244ed8aab223"),
  };
  const commands = mount({
    mode: "group",
    grants: [{ ...other, tier: "edit", skillName: "Later skill" }],
  });
  fireEvent.click(screen.getByRole("button", { name: "Remove Later skill" }));
  expect(commands).toEqual([{ type: "remove", target: other }]);
});

test("recipients beyond the first picker page keep their names and IDs stay out of labels and write metadata", () => {
  const otherGroup = {
    ...group,
    granteeGroupId: toSafeId<"organizationGroup">(
      "dea99010-c239-4bd0-89df-cfac1ba1f571",
    ),
  };
  const otherMember = { ...person, granteeUserId: "member-on-page-two" };
  const commands = mount({
    grants: [
      { ...otherGroup, tier: "edit", granteeName: "Civilní právo" },
      { ...otherMember, tier: "admin", granteeName: "Pavla Nová" },
    ],
  });
  expect(screen.getByText("Civilní právo")).toBeDefined();
  expect(screen.getByText("Pavla Nová")).toBeDefined();
  expect(document.body.textContent).not.toContain(otherGroup.granteeGroupId);
  expect(document.body.textContent).not.toContain(otherMember.granteeUserId);
  fireEvent.click(screen.getByRole("button", { name: "Remove Pavla Nová" }));
  expect(commands).toEqual([{ type: "remove", target: otherMember }]);
});

test("the last administrator sees why the level cannot be lowered", () => {
  mount({
    grants: [
      { ...person, tier: "admin" },
      { ...group, tier: "edit" },
    ],
    staged: true,
  });
  expect(screen.queryByRole("button", { name: "Lucie Vlčková" })).toBeNull();
  expect(
    screen.getByText(messages.errors.apiCodes.skillAccessLastAdmin),
  ).toBeDefined();
  expect(screen.getByRole("button", { name: groupName })).toBeDefined();
});

test("an organization manager may change the last direct Admin grant", () => {
  mount({
    grants: [{ ...person, tier: "admin" }],
    staged: true,
    organizationManager: true,
  });
  expect(screen.getByRole("button", { name: "Lucie Vlčková" })).toBeDefined();
  expect(
    screen.queryByText(messages.errors.apiCodes.skillAccessLastAdmin),
  ).toBeNull();
});
