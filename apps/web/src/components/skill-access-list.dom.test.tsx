import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { afterAll, afterEach, expect, test } from "bun:test";

import { unregisterDomEnvironment } from "@stll/property-testing/dom-environment";

import messages from "@/i18n/langs/en.json" with { type: "json" };
import type {
  GrantCommand,
  GrantTarget,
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
}: {
  grants: SkillGrant[];
  mode?: "group" | "skill";
  canAdmin?: boolean;
}) => {
  const commands: GrantCommand[] = [];
  render(
    <IntlProvider locale="en" messages={messages} timeZone="UTC">
      <TooltipProvider>
        <SkillAccessList
          mode={mode}
          grants={grants}
          options={
            mode === "skill"
              ? [
                  { target: organization, name: labels.scopeTeam },
                  { target: group, name: groupName },
                  {
                    target: person,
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
  expect(screen.getByText(labels.accessAdmin)).toBeDefined();
  expect(screen.getByText(labels.accessEdit)).toBeDefined();
  expect(screen.queryAllByRole("combobox")).toHaveLength(0);
  expect(screen.queryAllByRole("button")).toHaveLength(0);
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
    name: labels.accessAdmin,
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

const add = async (label: string, search: string) => {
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
  fireEvent.click(screen.getByRole("button", { name: messages.common.add }));
};

test("a direct grant can be added by email and the organization grant can be removed", async () => {
  const commands = mount({ grants: [{ ...organization, tier: "view" }] });
  await add(labels.accessAdd, "@advokati");
  fireEvent.click(
    screen.getByRole("button", { name: `Remove ${labels.scopeTeam}` }),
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

test("a group grant remains manageable before its skill picker page loads", () => {
  const other = {
    ...group,
    skillId: toSafeId<"agentSkill">("61da9413-02a6-44d8-9d36-244ed8aab223"),
  };
  const commands = mount({
    mode: "group",
    grants: [{ ...other, tier: "edit" }],
  });
  fireEvent.click(
    screen.getByRole("button", { name: `Remove ${other.skillId}` }),
  );
  expect(commands).toEqual([{ type: "remove", target: other }]);
});
