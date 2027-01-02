import { panic } from "better-result";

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

/**
 * Whether the application can remove a grant, read from the policy that would
 * let it. From then on a missing default is a choice, so the defaults stop
 * being owed for good: the state is the database's, and holds for every run
 * of this repair whichever release makes it.
 */
const GRANTS_ARE_MANAGED = `EXISTS (
      SELECT 1 FROM pg_catalog.pg_policy managed
       WHERE managed.polrelid = 'public.agent_skill_grants'::regclass
         AND managed.polcmd = 'd'
    )`;

/**
 * The author of a matter's skill edits it while they belong to the
 * organization and reach the matter. `stella_workspace_access` answers both
 * from the one matter access rule, so an author who left either is owed
 * nothing. The role is not read: `agent_skill_has_tier` caps the tier by the
 * role held at each use, so a grant waits unused until the role allows it.
 */
const authorReaches = (
  skill: string,
) => `${skill}.bound_workspace_id IS NOT NULL
      AND public.stella_workspace_access(
        ${skill}.organization_id, ${skill}.user_id, ${skill}.bound_workspace_id
      )`;

/** A team skill (`skill` names its row) without one of its default grants. */
export const defaultSkillGrantsOwed = (skill: string) => `(
      NOT EXISTS (
        SELECT 1 FROM public.agent_skill_grants g
         WHERE g.organization_id = ${skill}.organization_id
           AND g.skill_id = ${skill}.id AND g.grantee_type = 'organization'
      )
      OR (${authorReaches(skill)} AND NOT EXISTS (
        SELECT 1 FROM public.agent_skill_grants g
         WHERE g.organization_id = ${skill}.organization_id
           AND g.skill_id = ${skill}.id AND g.grantee_user_id = ${skill}.user_id
      ))
    )`;

const OWED = `agent_skills.scope = 'team' AND NOT ${GRANTS_ARE_MANAGED} AND ${defaultSkillGrantsOwed("agent_skills")}`;

export const createSkillGrantBackfill = ({
  batchSize = BATCH,
  ...options
}: PendingRowBackfillOptions = {}) =>
  createPendingRowBackfill(
    {
      name: "agent-skill-default-grants",
      introducedBy: MIGRATION,
      tableName: "agent_skills",
      pending: OWED,
      reason:
        "Team skills created before default grants need organization and eligible author access.",
      batchSize,
      walk: { workspaceSized: true, needsIndexes: [] },
      needsRepairs: {
        none: "A grant takes its skill's organization, so it meets the key either way.",
      },
      batch: async ({ tx, size, owed, cursor }) => {
        const window = pendingRowPickSql({
          relation: "public.agent_skills",
          pending: owed,
          owed,
          pick: { kind: "window", pageIndex: "agent_skills_pkey" },
          bound: cursor === null ? "first" : "after",
          skipLocked: false,
        });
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
              WHERE ${authorReaches("s")}
             ON CONFLICT DO NOTHING RETURNING 1
           )
           SELECT id::text AS id, (SELECT count(*)::int FROM inserted) AS written
             FROM pending_window ORDER BY pending_window.id DESC LIMIT 1`,
          cursor === null ? [size] : [size, cursor],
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
