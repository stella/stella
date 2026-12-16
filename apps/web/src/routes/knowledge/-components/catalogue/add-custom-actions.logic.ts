import { keysOf } from "@/lib/record-keys";

type AddCustomPermissions = {
  /** Admin or owner: may add organization-wide connectors. */
  canManageCustomTools: boolean;
  /** Holds `agentSkill:create`: may create private skills. */
  canCreateSkills: boolean;
};

// Which permission unlocks each action. Team scope for a new skill is a
// separate choice inside the gallery and import dialog, gated on
// `canManageCustomTools` there.
const ADD_CUSTOM_ACTION_GATE = {
  mcp: "canManageCustomTools",
  "skill-blueprint": "canCreateSkills",
  "skill-import": "canCreateSkills",
} as const satisfies Record<string, keyof AddCustomPermissions>;

type AddCustomAction = keyof typeof ADD_CUSTOM_ACTION_GATE;

const ADD_CUSTOM_ACTIONS = keysOf(ADD_CUSTOM_ACTION_GATE);

export const addCustomActions = (
  permissions: AddCustomPermissions,
): readonly AddCustomAction[] =>
  ADD_CUSTOM_ACTIONS.filter(
    (action) => permissions[ADD_CUSTOM_ACTION_GATE[action]],
  );
