// What somebody may do to one skill is decided by the grants, in SQL, and read
// in the application only by apps/api/src/lib/agent-skills/skill-tier.ts. A
// member role says nothing about one skill: a member may administer it, and an
// owner's key may not.
//
// Rejected outside the owner:
//   - a permission check that spends `agentSkill: ["update"]` or `["delete"]`
//     (`hasMemberPermission`, `hasManagementPermission` and their siblings),
//     inline or through a constant of the same file, and one whose actions
//     cannot be read;
//   - the same question about one action (`roleGrantsAction`);
//   - importing `agentSkillWriteCondition`, the rule the owner wraps, by name
//     or through the module's namespace;
//   - naming `agent_skill_has_tier` in SQL outside apps/api/src/db.
// Accepted: `agentSkill: ["create"]` and the other actions, which are not about
// an existing skill, and an endpoint's `permissions` config, which admits the
// role before the handler asks about the skill.

import type { Context, Plugin, Ranged } from "@oxlint/plugins";

import { guardEnforcesLine } from "../scripts/guard-rollouts.ts";
import {
  everyNode,
  filenameForContext,
  getCalleeName,
  getPropertyName,
  isAstNode,
  isIdentifierReference,
  isTestFile,
  repoRelativeFilename,
  resolveImport,
  resolveVariable,
  stableInitializer,
  staticStringValue,
  templateElementRaw,
  unwrapExpression,
} from "./utils.ts";
import type { AstNode, ScopeContext } from "./utils.ts";

const OWNER = "apps/api/src/lib/agent-skills/skill-tier.ts";
const DATABASE = "apps/api/src/db/";
const TIER_FUNCTION = "agent_skill_has_tier";
const WRITE_RULE = "agentSkillWriteCondition";

const PERMISSION_CHECKS: ReadonlySet<string> = new Set([
  "grantsPermissions",
  "hasCurrentMemberPermission",
  "hasManagementPermission",
  "hasMemberPermission",
  "memberHasPermissions",
  "roleAllows",
]);
/** Asks about one action: `(role, resource, action)`. */
const ACTION_CHECK = "roleGrantsAction";
const WRITE_ACTIONS: ReadonlySet<string> = new Set(["update", "delete"]);

/** The expression, or the initializer of the constant of this file it names. */
const valueOf = (context: ScopeContext, node: unknown): AstNode | null => {
  const value = unwrapExpression(node);
  if (!isIdentifierReference(value)) {
    return value;
  }
  const variable = resolveVariable(context, value);
  const initializer = variable === null ? null : stableInitializer(variable);
  return initializer === null ? value : unwrapExpression(initializer);
};

/** Whether the actions include a write, or cannot be read. */
const mayWrite = (context: ScopeContext, actions: unknown): boolean => {
  const value = valueOf(context, actions);
  if (value?.type !== "ArrayExpression" || !Array.isArray(value.elements)) {
    return true;
  }
  return value.elements.some((element) => {
    const action = staticStringValue(element);
    return action === null || WRITE_ACTIONS.has(action);
  });
};

const spendsSkillWrite = (context: ScopeContext, argument: unknown): boolean =>
  everyNode(valueOf(context, argument)).some(
    (node) =>
      node.type === "Property" &&
      getPropertyName(node.key) === "agentSkill" &&
      mayWrite(context, node.value),
  );

const asksSkillWrite = (
  context: ScopeContext,
  [, resource, action]: readonly unknown[],
): boolean => {
  if (staticStringValue(valueOf(context, resource)) !== "agentSkill") {
    return false;
  }
  const name = staticStringValue(valueOf(context, action));
  return name === null || WRITE_ACTIONS.has(name);
};

/** The rule judges what a change touched until its rollout ends. */
const enforced = (context: Context, { range: [start, end] }: Ranged) => {
  const file = filenameForContext(context);
  const lineAt = (index: number) =>
    context.sourceCode.getLocFromIndex(index).line;
  for (let line = lineAt(start); line <= lineAt(end); line += 1) {
    if (guardEnforcesLine({ guard: "skill-access-owner", file, line })) {
      return true;
    }
  }
  return false;
};

export default {
  meta: { name: "skill-access-owner" },
  rules: {
    "skill-access-owner": {
      meta: {
        type: "problem",
        messages: {
          skillAccessOwner:
            "Ask mayWriteSkill or skillWriteCondition from apps/api/src/lib/agent-skills/skill-tier.ts what the caller may do to a skill, with the tier read beside it (callerSkillTier); the member role does not decide it.",
        },
        schema: [],
      },
      createOnce(context) {
        const report = (node: Ranged) => {
          if (enforced(context, node)) {
            context.report({ node, messageId: "skillAccessOwner" });
          }
        };
        return {
          before() {
            const filename = repoRelativeFilename(context);
            if (filename.endsWith(OWNER) || isTestFile(filename)) {
              return false;
            }
            const text = context.sourceCode.text;
            return text.includes("agentSkill") || text.includes(TIER_FUNCTION);
          },
          CallExpression(node) {
            const name = getCalleeName(node.callee);
            const imported = resolveImport(context, node.callee)?.imported;
            if (
              (name === ACTION_CHECK || imported === ACTION_CHECK) &&
              asksSkillWrite(context, node.arguments)
            ) {
              report(node);
            }
            if (
              ((name !== null && PERMISSION_CHECKS.has(name)) ||
                (imported !== undefined && PERMISSION_CHECKS.has(imported))) &&
              node.arguments.some((argument) =>
                spendsSkillWrite(context, argument),
              )
            ) {
              report(node);
            }
          },
          ImportSpecifier(node) {
            if (
              isAstNode(node.imported) &&
              getPropertyName(node.imported) === WRITE_RULE
            ) {
              report(node);
            }
          },
          MemberExpression(node) {
            if (resolveImport(context, node)?.imported === WRITE_RULE) {
              report(node);
            }
          },
          Literal(node) {
            if (
              !repoRelativeFilename(context).includes(DATABASE) &&
              typeof node.value === "string" &&
              node.value.includes(TIER_FUNCTION)
            ) {
              report(node);
            }
          },
          TemplateElement(node) {
            if (
              !repoRelativeFilename(context).includes(DATABASE) &&
              templateElementRaw(node)?.includes(TIER_FUNCTION) === true
            ) {
              report(node);
            }
          },
        };
      },
    },
  },
} satisfies Plugin;
