import { expect, test } from "bun:test";

import { lintSingleRule } from "./lint-single-rule.ts";

const HANDLER = "apps/api/src/handlers/skills/example.ts";
const lint = async (lines: string[], sourcePath = HANDLER) =>
  await lintSingleRule("skill-access-owner", lines.join("\n"), {
    cwd: "scratch",
    sourcePath,
  });

test("rejects deciding a write to a skill from the member role", async () => {
  expect(
    await lint([
      'import { hasMemberPermission as may } from "@/api/lib/permission-authorization";',
      'const WRITE = { agentSkill: ["comment", "delete"] };',
      'const ACTIONS = ["update"];',
      'export const a = hasManagementPermission(role, { agentSkill: ["update"] });',
      "export const b = may(role, WRITE);",
      "export const c = hasMemberPermission(role, { agentSkill: ACTIONS });",
      "export const d = hasMemberPermission(role, { agentSkill: [spends] });",
      'export const e = memberHasPermissions({ role, permissions: { agentSkill: ["delete"] } });',
    ]),
  ).toEqual([4, 5, 6, 7, 8]);
});

test("rejects the permission package's own checks", async () => {
  expect(
    await lint([
      'import { roleAllows } from "@stll/permissions";',
      'import { roleGrantsAction as grants } from "@stll/permissions/role-grants";',
      'export const a = roleAllows(role, { agentSkill: ["update"] });',
      'export const b = grants(role, "agentSkill", "delete");',
      'export const c = grants(role, "agentSkill", action);',
      'export const d = grants(role, "agentSkill", "create");',
      'export const e = grants(role, "template", "update");',
    ]),
  ).toEqual([3, 4, 5]);
});

test("rejects the rule through its module's namespace", async () => {
  expect(
    await lint([
      'import * as rls from "@/api/db/rls";',
      'export const rule = rls.agentSkillWriteCondition("edit");',
      "export const other = rls.organizationManagerCheck;",
    ]),
  ).toEqual([2]);
});

test("rejects the grants function in a plain string", async () => {
  const lines = [
    "export const mine = sql.raw(\"agent_skill_has_tier(org, id, 'edit')\");",
  ];
  expect(await lint(lines)).toEqual([1]);
  expect(await lint(lines, "apps/api/src/db/rls.ts")).toEqual([]);
});

test("rejects reaching the rule or the grants past the owner", async () => {
  const lines = [
    'import { agentSkillWriteCondition } from "@/api/db/rls";',
    "export const rule = agentSkillWriteCondition;",
    "export const mine = sql`agent_skill_has_tier(org, id, 'edit')`;",
  ];
  expect(await lint(lines)).toEqual([1, 3]);
  expect(await lint(lines.slice(2), "apps/api/src/db/rls.ts")).toEqual([]);
});

test("allows other permissions, an endpoint's admission and the owner", async () => {
  expect(
    await lint([
      'export const create = hasManagementPermission(role, { agentSkill: ["create"] });',
      'export const other = hasMemberPermission(role, { template: ["update"] });',
      'export const config = { permissions: { agentSkill: ["update"] } };',
    ]),
  ).toEqual([]);
  expect(
    await lint(
      [
        'export const spends = hasMemberPermission(role, { agentSkill: ["update"] });',
      ],
      "apps/api/src/lib/agent-skills/skill-tier.ts",
    ),
  ).toEqual([]);
});
