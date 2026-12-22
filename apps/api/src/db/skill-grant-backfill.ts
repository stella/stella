import { panic } from "better-result";

import { ORGANIZATION_MANAGEMENT_ROLES } from "@stll/permissions";

import { pendingRowPickSql } from "@/api/lib/db/aggregate-lock/pending-row-locks";
import { isRecord } from "@/api/lib/type-guards";

import { organizationKeyRepair } from "./online-ddl";
import type { TenantKey } from "./online-ddl";
import {
  LIBRARY_ITEM_ORGANIZATION_UNIQUE_INDEXES,
  ONLINE_UNIQUE_INDEX_NAMES,
} from "./online-unique-indexes";
import {
  createPendingRowBackfill,
  type PendingRowBackfillOptions,
} from "./pending-row-backfill";

const MIGRATION = "20261222023132_agent_skill_grants";
const BATCH = 250;

const AGENT_SKILLS_ORGANIZATION_INDEX =
  LIBRARY_ITEM_ORGANIZATION_UNIQUE_INDEXES.find(
    (index) =>
      index.name === ONLINE_UNIQUE_INDEX_NAMES.AGENT_SKILLS_ID_ORG_UIDX,
  ) ??
  panic(
    `${ONLINE_UNIQUE_INDEX_NAMES.AGENT_SKILLS_ID_ORG_UIDX} is not a declared library item organization key`,
  );

// A fresh database only has the skill's composite key after the online
// index phase. The grant trigger checks both columns from the first insert.
export const SKILL_GRANT_TENANT_KEY = {
  tableName: "agent_skill_grants",
  index: AGENT_SKILLS_ORGANIZATION_INDEX,
  attachUnique: false,
  foreignKey: {
    name: "agent_skill_grants_skill_fk",
    column: "skill_id",
    onDelete: "cascade",
  },
  replaces: "agent_skill_grants_skill_id_fk",
  whenBlocked: "report",
} as const satisfies TenantKey;

export const skillGrantKeyRepair = organizationKeyRepair(
  SKILL_GRANT_TENANT_KEY,
  MIGRATION,
);

// The organization row marks a completed skill. Both grants commit together,
// so a later member removal never causes a personal grant to be recreated.
export const createSkillGrantBackfill = ({
  batchSize = BATCH,
  ...options
}: PendingRowBackfillOptions = {}) =>
  createPendingRowBackfill(
    {
      name: "agent-skill-default-grants",
      introducedBy: MIGRATION,
      tableName: "agent_skills",
      pending: `agent_skills.scope = 'team' AND NOT EXISTS (
      SELECT 1 FROM public.agent_skill_grants g
       WHERE g.organization_id = agent_skills.organization_id
         AND g.skill_id = agent_skills.id AND g.grantee_type = 'organization'
    )`,
      reason:
        "Team skills created before default grants need organization and eligible author access.",
      batchSize,
      walk: { workspaceSized: true },
      batch: async ({ tx, size, owed, cursor }) => {
        const window = pendingRowPickSql({
          relation: "public.agent_skills",
          pending: owed,
          owed,
          pick: { kind: "window", pageIndex: "agent_skills_pkey" },
          bound: cursor === null ? "first" : "after",
          skipLocked: false,
        });
        const roles = [...ORGANIZATION_MANAGEMENT_ROLES, "member"].join(",");
        const [last] = await tx.query(
          `WITH ${window},
           skills AS MATERIALIZED (
             SELECT s.id, s.organization_id, s.user_id, s.bound_workspace_id
               FROM public.agent_skills s JOIN pending_picked p ON p.id = s.id
           ),
           inserted AS (
             INSERT INTO public.agent_skill_grants
               (organization_id, skill_id, grantee_type, grantee_user_id, tier)
             SELECT organization_id, id, 'organization', NULL::text, 'view' FROM skills
             UNION ALL
             SELECT s.organization_id, s.id, 'user', s.user_id, 'admin' FROM skills s
               JOIN public.member m ON m.organization_id = s.organization_id AND m.user_id = s.user_id
              WHERE s.bound_workspace_id IS NOT NULL
                AND m.role = ANY(string_to_array(${cursor === null ? "$2" : "$3"}, ','))
             ON CONFLICT DO NOTHING RETURNING 1
           )
           SELECT id::text AS id, (SELECT count(*)::int FROM inserted) AS written
             FROM pending_window ORDER BY pending_window.id DESC LIMIT 1`,
          cursor === null ? [size, roles] : [size, cursor, roles],
        );
        if (last === undefined) {
          return { cursor: null, done: true, value: 0 };
        }
        if (
          !isRecord(last) ||
          typeof last["id"] !== "string" ||
          typeof last["written"] !== "number"
        ) {
          return panic("Invalid skill grants batch result");
        }
        return { cursor: last["id"], done: false, value: last["written"] };
      },
    },
    options,
  );
