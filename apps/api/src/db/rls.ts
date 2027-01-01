import { sql } from "drizzle-orm";
import type { SQL } from "drizzle-orm";
import * as p from "drizzle-orm/pg-core";

import { TIME_ENTRY_ACTIVITY_GROUP } from "@stll/api-contract";
import { ORGANIZATION_MANAGEMENT_ROLES } from "@stll/permissions";

import type { EntityReferenceClassification } from "./entity-feature-policies";
import { entityFeaturePolicies } from "./entity-feature-policies";
import { INGESTION_ROLE_NAME } from "./role-names";

export const stella = p.pgRole("stella").existing();

// Narrow write role used only by the case-law ingestion daemon.
// Bootstrapped in 20260516000000_case_law_ingestion_role.
export const stellaIngestion = p.pgRole(INGESTION_ROLE_NAME).existing();

// The v0.7.22 case-law reader remains intact for the bounded rollout window.
// Remove it after that release can no longer be deployed or used for rollback.
export const stellaCaseLawReader = p.pgRole("stella_caselaw_reader").existing();

// Read-only role for the public case-law and legislation corpus. Every
// relation is column-restricted by the public-law relation map.
export const stellaPublicLawReader = p
  .pgRole("stella_public_law_reader")
  .existing();

// Anonymous sanctions screening may read only the global reference lists.
export const stellaPublicSanctionsReader = p
  .pgRole("stella_public_sanctions_reader")
  .existing();

// Operator login that pre-computes decision analyses. It reads a narrow column
// set of the two case-law relations the computation needs and may write exactly
// one column, case_law_decisions.analysis.
export const stellaCaseLawAnalysisWriter = p
  .pgRole("stella_case_law_analysis_writer")
  .existing();

// Read-only role for internal case-law analysis. Column-restricted to the
// corpus relations that analysis reads; it holds nothing on tenant tables.
export const stellaCaseLawAnalysisReader = p
  .pgRole("stella_case_law_analysis_reader")
  .existing();

// Read-only role for internal corpus sampling. Column-restricted to the corpus
// relations a sample reads; it holds nothing on tenant tables.
export const stellaCorpusSampleReader = p
  .pgRole("stella_corpus_sample_reader")
  .existing();

/** Session setting keys set via `set_config` per transaction. */
export const SETTING_WORKSPACE_IDS = "app.workspace_ids";
export const SETTING_WORKSPACE_ACCESS_MODE = "app.workspace_access_mode";
export const SETTING_ORGANIZATION_ID = "app.organization_id";
export const SETTING_USER_ID = "app.user_id";
export const SETTING_ACCOUNT_EXPORT_ORGANIZATION_ID =
  "app.account_export_organization_id";
export const SETTING_ACCOUNT_EXPORT_USER_ID = "app.account_export_user_id";
/**
 * Organization ids, comma-separated, whose row this transaction may delete.
 * The organization delete guard trigger refuses every other row; only the
 * deletion owner (completeOrganizationDeletion) sets it in production.
 */
export const SETTING_ORGANIZATION_DELETION_IDS =
  "app.organization_deletion_ids";

export const WORKSPACE_ACCESS_MODE = {
  explicit: "explicit",
  membership: "membership",
} as const;
export const WORKSPACE_ACCESS_VIEW_NAME = "stella_authorized_workspaces";

// Created by the authorization migration because its owner-evaluated query is
// intentionally outside Drizzle's declarative table model. Registering it as
// existing keeps schema introspection/parity aware of the managed object.
export const stellaAuthorizedWorkspaces = p
  .pgView(WORKSPACE_ACCESS_VIEW_NAME, {
    authorizedWorkspaceId: p.uuid("authorized_workspace_id").notNull(),
    workspaceStatus: p.text("workspace_status"),
  })
  .existing();

/**
 * Explicit mode is used by deliberately narrowed jobs and security tests.
 * The owner-evaluated security-barrier view unions those IDs with the live
 * membership-derived set in membership mode. Explicit IDs stay additive there
 * so a create transaction can authorize its new workspace before inserting
 * workspace_members. The direct array check keeps validated point operations
 * constant-size; when it misses, the planner-visible set lookup can run as a
 * semi-join or hashed subplan once per statement instead of invoking a SQL
 * function for every candidate row.
 *
 * Postgres keeps a policy as it was written and the schema is compared with
 * that text, so a table names the wording its migration used; a new table
 * takes the default.
 */
const workspaceAccessCheck = (
  workspaceId: SQL,
  wording: "case" | "caseWithoutAlias" | "or" = "case",
) => {
  const named = sql`${workspaceId} = ANY(
    COALESCE(
      NULLIF(
        (SELECT pg_catalog.current_setting(
          '${sql.raw(SETTING_WORKSPACE_IDS)}', true
        )),
        ''
      )::uuid[],
      ARRAY[]::uuid[]
    )
  )`;
  const alias = sql.raw(wording === "caseWithoutAlias" ? "" : "aw");
  const column = sql.raw(
    wording === "caseWithoutAlias"
      ? `${WORKSPACE_ACCESS_VIEW_NAME}.authorized_workspace_id`
      : "aw.authorized_workspace_id",
  );
  const namedOr =
    wording === "or"
      ? (authorized: SQL) => sql`(${named} OR ${authorized})`
      : (authorized: SQL) => sql`CASE
  WHEN ${named}
  THEN true
  ELSE ${authorized}
END`;
  return namedOr(sql`${workspaceId} IN (
    SELECT ${column}
    FROM public.${sql.raw(WORKSPACE_ACCESS_VIEW_NAME)} ${alias}
  )`);
};

export const workspaceCheck = workspaceAccessCheck(sql`workspace_id`);

/** Check the row's `id` against the transaction workspace authorization.
 * Only for `workspaces`, whose `id` is the workspace id: on any other table
 * `id` never matches and every row reads as hidden; use `workspaceCheck`. */
export const workspaceIdCheck = workspaceAccessCheck(sql`id`);

// Embedded chat data must remain visible only while every contributing
// workspace is still usable. `IS NULL` makes malformed PostgreSQL arrays fail
// closed; array-level NOT NULL constraints do not reject NULL elements.
// Explicit pinned IDs stay additive here exactly as in the scalar check:
// without the pin bypass, sealing a workspace to 'deleting' would hide its
// embedded-data threads from the deletion transaction's own cleanup DELETE,
// leaving rows that break the workspaces FK.
// sql-perf-allow: bounded by one row's workspace ID array and one authorization probe per element
const workspaceArrayCheck = (workspaceIds: SQL) => sql`NOT EXISTS (
  SELECT 1
  FROM pg_catalog.unnest(${workspaceIds}) AS scoped_workspace(workspace_id)
  WHERE scoped_workspace.workspace_id IS NULL
    OR NOT (
      scoped_workspace.workspace_id = ANY(
        COALESCE(
          NULLIF(
            (SELECT pg_catalog.current_setting(
              '${sql.raw(SETTING_WORKSPACE_IDS)}', true
            )),
            ''
          )::uuid[],
          ARRAY[]::uuid[]
        )
      )
      OR EXISTS (
        SELECT 1
        FROM public.${sql.raw(WORKSPACE_ACCESS_VIEW_NAME)} aw
        WHERE aw.authorized_workspace_id = scoped_workspace.workspace_id
          AND aw.workspace_status <> 'deleting'
      )
    )
)`;

export const organizationCheck = sql`organization_id =
  (SELECT current_setting(
    '${sql.raw(SETTING_ORGANIZATION_ID)}', true
  ))`;

export const workspaceInsertCheck = sql`${organizationCheck} AND (
  NULLIF((SELECT pg_catalog.current_setting(
    '${sql.raw(SETTING_USER_ID)}', true
  )), '') IS NOT NULL
  OR (SELECT pg_catalog.current_setting(
    '${sql.raw(SETTING_WORKSPACE_ACCESS_MODE)}', true
  )) = '${sql.raw(WORKSPACE_ACCESS_MODE.explicit)}'
)`;

const userCheck = sql`user_id =
  (SELECT current_setting(
    '${sql.raw(SETTING_USER_ID)}', true
  ))`;

const authOrganizationCheck = sql`id =
  (SELECT current_setting(
    '${sql.raw(SETTING_ORGANIZATION_ID)}', true
  ))`;

// sql-perf-allow: bounded by one user ID and session organization per RLS row
const authUserVisibleCheck = sql`(
  id = (SELECT current_setting(
    '${sql.raw(SETTING_USER_ID)}', true
  ))
  OR EXISTS (
    SELECT 1
    FROM member m
    WHERE m.user_id = "user".id
      AND m.organization_id = (SELECT current_setting(
        '${sql.raw(SETTING_ORGANIZATION_ID)}', true
      ))
  )
  OR (
    "user".deleted_at IS NOT NULL
    AND (
      EXISTS (
        SELECT 1
        FROM task_assignees ta
        JOIN workspaces w ON w.id = ta.workspace_id
        WHERE ta.user_id = "user".id
          AND ${workspaceAccessCheck(sql`ta.workspace_id`)}
          AND w.organization_id = (SELECT current_setting(
            '${sql.raw(SETTING_ORGANIZATION_ID)}', true
          ))
      )
      OR EXISTS (
        SELECT 1
        FROM entities e
        JOIN workspaces w ON w.id = e.workspace_id
        WHERE (e.created_by = "user".id OR e.last_edited_by = "user".id)
          AND ${workspaceAccessCheck(sql`e.workspace_id`)}
          AND w.organization_id = (SELECT current_setting(
            '${sql.raw(SETTING_ORGANIZATION_ID)}', true
          ))
      )
    )
  )
)`;

const allowAllRows = sql`true`;
const denyAllRows = sql`false`;

// `data_workspace_ids` records every workspace whose content is
// embedded in the thread (citations, document excerpts, etc.). The
// empty default means "no workspace data embedded" — true global
// chats. Any non-empty value must be a subset of the session's
// accessible workspaces, which prevents a stored search-summary
// thread from outliving the user's access to a contributing matter.
const chatThreadDataScopeCheck = sql`(
  cardinality(data_workspace_ids) = 0
  OR ${workspaceArrayCheck(sql`chat_threads.data_workspace_ids`)}
)`;

const chatThreadScopeCheck = sql`(
  ${userCheck} AND
  ${organizationCheck} AND
  (workspace_id IS NULL OR ${workspaceCheck}) AND
  ${chatThreadDataScopeCheck}
)`;

// A share of the thread that covers the reader: one naming them, or the
// thread's matter share. `chat_thread_shares` policies never read
// `chat_threads`, so this lookup cannot recurse; they admit a matter share
// only to a reader who passes the workspace check for its matter, which the
// share must name as the thread's own (`threadWorkspaceIdSql`).
const chatThreadShareCheck = (
  threadIdSql: SQL,
  threadWorkspaceIdSql: SQL,
) => sql`EXISTS (
  SELECT 1 FROM chat_thread_shares cts
  WHERE cts.thread_id = ${threadIdSql}
    AND cts.organization_id = (SELECT current_setting(
      '${sql.raw(SETTING_ORGANIZATION_ID)}', true
    ))
    AND (
      (cts.target_kind = 'member' AND cts.user_id = (SELECT current_setting(
        '${sql.raw(SETTING_USER_ID)}', true
      )))
      OR (cts.target_kind = 'matter' AND cts.workspace_id = ${threadWorkspaceIdSql})
    )
)`;

// A share of the thread that lets the writer send into it: a `cowork` share
// naming them, or the thread's `cowork` matter share. The matter share
// covers only a writer who passes the workspace check for the thread's
// matter, which every caller applies to the row it guards.
const chatThreadCoworkShareCheck = (
  threadIdSql: SQL,
  threadWorkspaceIdSql: SQL,
) => sql`EXISTS (
  SELECT 1 FROM chat_thread_shares cts
  WHERE cts.thread_id = ${threadIdSql}
    AND cts.organization_id = (SELECT current_setting(
      '${sql.raw(SETTING_ORGANIZATION_ID)}', true
    ))
    AND cts.role = 'cowork'
    AND (
      (cts.target_kind = 'member' AND cts.user_id = (SELECT current_setting(
        '${sql.raw(SETTING_USER_ID)}', true
      )))
      OR (cts.target_kind = 'matter' AND cts.workspace_id = ${threadWorkspaceIdSql})
    )
)`;

// The matters the owner pinned to the thread. A reader the thread is shared
// with must be able to open every one of them too: the thread names them in
// its settings, so a pin to a matter the reader cannot open would hand them
// that matter's id.
const chatThreadPinnedScopeCheck = sql`(
  cardinality(context_matter_ids) = 0
  OR ${workspaceArrayCheck(sql`chat_threads.context_matter_ids`)}
)`;

// Who may write the conversation of the `chat_threads` row aliased `ct`: its
// owner, or a co-worker (a `cowork` share covers them) who also reaches every
// matter pinned to it, as a reader must. Every row written under this check
// still names its writer where the table records one, and the thread's
// organization, matter and embedded-data checks apply under the writer's own
// access. Rename, delete, settings and shares stay the owner's.
const chatThreadWriterCheck = sql`(
  ct.user_id = (SELECT current_setting(
    '${sql.raw(SETTING_USER_ID)}', true
  ))
  OR (
    ${chatThreadCoworkShareCheck(sql`ct.id`, sql`ct.workspace_id`)}
    AND (
      cardinality(ct.context_matter_ids) = 0
      OR ${workspaceArrayCheck(sql`ct.context_matter_ids`)}
    )
  )
)`;

// Reading a thread: its owner, a named participant, or anyone who can open
// its matter when it is shared with the matter. Each reader is held to the
// same organization, matter and embedded-data scope under their own access,
// and a reader through a share also to every pinned matter, so a participant
// who cannot open a matter the thread names does not see the thread. Writing
// is the owner's or a co-worker's (`chatThreadWriterCheck`,
// `chatThreadUpdateCheck`); creating and deleting the thread
// (`chatThreadScopeCheck`), renaming it, its settings, run target and shares
// stay the owner's.
const chatThreadReadCheck = sql`(
  (${userCheck} OR (${chatThreadShareCheck(sql`chat_threads.id`, sql`chat_threads.workspace_id`)} AND ${chatThreadPinnedScopeCheck})) AND
  ${organizationCheck} AND
  (workspace_id IS NULL OR ${workspaceCheck}) AND
  ${chatThreadDataScopeCheck}
)`;

// Changing a thread: its owner, or a co-worker whose send moves what a turn
// moves (its turn number, data scope and pins, compaction schedule, adoption
// token). Columns only the owner may change (title, settings, run target,
// matter, ownership, the owner's own read and pin state) are refused to
// anyone else by `chat_threads_participant_update_guard`, and a turn that
// widens a shared thread's matters is held to every participant's access by
// `chat_threads_shared_scope_lock`.
const chatThreadUpdateCheck = sql`(
  (${userCheck} OR (${chatThreadCoworkShareCheck(sql`chat_threads.id`, sql`chat_threads.workspace_id`)} AND ${chatThreadPinnedScopeCheck})) AND
  ${organizationCheck} AND
  (workspace_id IS NULL OR ${workspaceCheck}) AND
  ${chatThreadDataScopeCheck}
)`;

// Messages inherit the data scope from their owning thread. RLS on
// `chat_messages` joins `chat_threads` so a leaked global thread
// row cannot expose its messages even if the thread row itself
// somehow becomes readable.
const chatMessageThreadScopeCheck = sql`EXISTS (
    SELECT 1 FROM chat_threads ct
    WHERE ct.id = chat_messages.thread_id
      AND ct.organization_id = (SELECT current_setting(
        '${sql.raw(SETTING_ORGANIZATION_ID)}', true
      ))
      AND (
        cardinality(ct.data_workspace_ids) = 0
        OR ${workspaceArrayCheck(sql`ct.data_workspace_ids`)}
      )
  )`;

// The thread join above is readable by the thread's shares too, so a write
// also proves the writer owns the thread or co-works in it. A message names
// its writer: who sent it, or for an answer who asked for it.
const chatMessageScopeCheck = sql`(
  ${userCheck} AND
  (workspace_id IS NULL OR ${workspaceCheck}) AND
  ${chatMessageThreadScopeCheck} AND
  EXISTS (
    SELECT 1 FROM chat_threads ct
    WHERE ct.id = chat_messages.thread_id
      AND ${chatThreadWriterCheck}
  )
)`;

// Changing a stored message: anyone who may write the thread, since whoever
// stops a turn waiting on its sender settles that turn's answer; the handlers
// keep editing a message to the people allowed to.
const chatMessageUpdateCheck = sql`(
  (workspace_id IS NULL OR ${workspaceCheck}) AND
  ${chatMessageThreadScopeCheck} AND
  EXISTS (
    SELECT 1 FROM chat_threads ct
    WHERE ct.id = chat_messages.thread_id
      AND ${chatThreadWriterCheck}
  )
)`;

// Deleting a stored message: the thread's owner, whose history edits rewrite
// every later message whoever wrote it; or a writer of the thread, of their
// own message, or of anyone's once their rewrite has kept it in this same
// transaction (`chat_message_rewrites.kept_in_transaction`), so a co-worker's
// edit removes nothing it did not keep as it stands now.
// sql-perf-allow: bounded by one message row; the probes seek its thread by chat_threads_pkey, its shares by chat_thread_shares_target_key and its kept copies by chat_message_rewrites_thread_message_idx
const chatMessageChangeCheck = sql`(
  (workspace_id IS NULL OR ${workspaceCheck}) AND
  ${chatMessageThreadScopeCheck} AND
  EXISTS (
    SELECT 1 FROM chat_threads ct
    WHERE ct.id = chat_messages.thread_id
      AND (
        ct.user_id = (SELECT current_setting(
          '${sql.raw(SETTING_USER_ID)}', true
        ))
        OR (
          ${chatThreadWriterCheck}
          AND (
            chat_messages.user_id = (SELECT current_setting(
              '${sql.raw(SETTING_USER_ID)}', true
            ))
            OR EXISTS (
              SELECT 1 FROM chat_message_rewrites kept
              WHERE kept.thread_id = chat_messages.thread_id
                AND kept.message_id = chat_messages.id
                AND kept.editor_user_id = (SELECT current_setting(
                  '${sql.raw(SETTING_USER_ID)}', true
                ))
                AND kept.kept_in_transaction = (SELECT pg_catalog.pg_current_xact_id())
            )
          )
        )
      )
  )
)`;

// Reading messages: whoever may read the thread, not whoever wrote them.
// The owner is found through the thread, not the message's own `user_id`, so
// a message is never readable for being authored by the reader alone.
// A message carries its thread's matter, so a matter share matches it on the
// message row.
// sql-perf-allow: bounded by one message row; both probes seek one thread, by chat_threads_pkey and chat_thread_shares_target_key
const chatMessageReadCheck = sql`(
  (
    EXISTS (
      SELECT 1 FROM chat_threads ct
      WHERE ct.id = chat_messages.thread_id
        AND ct.user_id = (SELECT current_setting(
          '${sql.raw(SETTING_USER_ID)}', true
        ))
    )
    OR ${chatThreadShareCheck(sql`chat_messages.thread_id`, sql`chat_messages.workspace_id`)}
  ) AND
  (workspace_id IS NULL OR ${workspaceCheck}) AND
  ${chatMessageThreadScopeCheck}
)`;

// Visibility comes from the replaced message, including global-thread and
// embedded-matter scope. The copied tenant columns must match their parent.
const chatMessageRevisionScopeCheck = sql`EXISTS (
  SELECT 1 FROM chat_messages cm
  WHERE cm.id = chat_message_revisions.message_id
    AND cm.thread_id = chat_message_revisions.thread_id
    AND cm.workspace_id IS NOT DISTINCT FROM chat_message_revisions.workspace_id
    AND EXISTS (
      SELECT 1 FROM chat_threads ct
      WHERE ct.id = chat_message_revisions.thread_id
        AND ct.organization_id = (SELECT current_setting(
          '${sql.raw(SETTING_ORGANIZATION_ID)}', true
        ))
        AND (
          cardinality(ct.data_workspace_ids) = 0
          OR ${workspaceArrayCheck(sql`ct.data_workspace_ids`)}
        )
    )
)`;

// The parent message is readable by the thread's participants too, so a
// revision write also proves the writer may edit that answer: in a shared
// thread the sender of its turn (who asked for it) while they may write the
// thread, the owner included only for their own turns; in a thread shared
// with no one its owner. The revision names its writer.
// sql-perf-allow: bounded by one revision row; the probes seek its message by chat_messages_pkey, its thread by chat_threads_pkey and its shares by chat_thread_shares_target_key
const chatMessageRevisionWriteCheck = sql`(
  ${chatMessageRevisionScopeCheck} AND
  (workspace_id IS NULL OR ${workspaceCheck}) AND
  chat_message_revisions.created_by = (SELECT current_setting(
    '${sql.raw(SETTING_USER_ID)}', true
  )) AND
  EXISTS (
    SELECT 1 FROM chat_threads ct
    JOIN chat_messages cm ON cm.thread_id = ct.id
    WHERE ct.id = chat_message_revisions.thread_id
      AND cm.id = chat_message_revisions.message_id
      AND (
        (
          cm.user_id = (SELECT current_setting(
            '${sql.raw(SETTING_USER_ID)}', true
          ))
          AND ${chatThreadWriterCheck}
        )
        OR (
          ct.user_id = (SELECT current_setting(
            '${sql.raw(SETTING_USER_ID)}', true
          ))
          AND NOT EXISTS (
            SELECT 1 FROM chat_thread_shares shared
            WHERE shared.thread_id = ct.id
          )
        )
      )
  )
)`;

// Turn rows carry the message-like ownership columns needed for constant-time
// tenant filters, then prove that those discriminators match the owning thread.
// The thread join also applies the embedded-data scope, exactly as messages do.
// A turn names whose message started it, and runs as them: a new turn is its
// writer's, in a thread they own or co-work in.
const chatTurnScopeCheck = sql`(
  ${userCheck} AND
  ${organizationCheck} AND
  (workspace_id IS NULL OR ${workspaceCheck}) AND
  EXISTS (
    SELECT 1 FROM chat_threads ct
    WHERE ct.id = chat_turns.thread_id
      AND ct.organization_id = chat_turns.organization_id
      AND ct.workspace_id IS NOT DISTINCT FROM chat_turns.workspace_id
      AND (
        cardinality(ct.data_workspace_ids) = 0
        OR ${workspaceArrayCheck(sql`ct.data_workspace_ids`)}
      )
      AND ${chatThreadWriterCheck}
  )
)`;

// Changing a turn: anyone who may write its thread, since any of them may
// stop the running one; steering it and answering its questions stay its
// sender's (the handlers read the turn as the caller's own first).
const chatTurnChangeCheck = sql`(
  ${organizationCheck} AND
  (workspace_id IS NULL OR ${workspaceCheck}) AND
  EXISTS (
    SELECT 1 FROM chat_threads ct
    WHERE ct.id = chat_turns.thread_id
      AND ct.organization_id = chat_turns.organization_id
      AND ct.workspace_id IS NOT DISTINCT FROM chat_turns.workspace_id
      AND (
        cardinality(ct.data_workspace_ids) = 0
        OR ${workspaceArrayCheck(sql`ct.data_workspace_ids`)}
      )
      AND ${chatThreadWriterCheck}
  )
)`;

// Reading a turn's state (which turn runs, its run, its timing): whoever may
// read its thread, so a reader can follow the running answer. The ownership
// columns must still match the thread. A turn carries its thread's matter,
// so a matter share matches it on the turn row; a reader through a share
// must also reach every matter pinned to the thread, as for the thread itself.
const chatTurnReadCheck = sql`(
  ${organizationCheck} AND
  (workspace_id IS NULL OR ${workspaceCheck}) AND
  EXISTS (
    SELECT 1 FROM chat_threads ct
    WHERE ct.id = chat_turns.thread_id
      AND ct.organization_id = chat_turns.organization_id
      AND ct.workspace_id IS NOT DISTINCT FROM chat_turns.workspace_id
      AND (
        cardinality(ct.data_workspace_ids) = 0
        OR ${workspaceArrayCheck(sql`ct.data_workspace_ids`)}
      )
      AND (
        ct.user_id = (SELECT current_setting(
          '${sql.raw(SETTING_USER_ID)}', true
        ))
        OR (
          ${chatThreadShareCheck(sql`chat_turns.thread_id`, sql`chat_turns.workspace_id`)}
          AND (
            cardinality(ct.context_matter_ids) = 0
            OR ${workspaceArrayCheck(sql`ct.context_matter_ids`)}
          )
        )
      )
  )
)`;

// A thread's queue is one for everyone who may write the thread: each of
// them sees it, and moving or sending a message rewrites the others'
// positions. A queued message is added only as its writer's own; changing
// its request is its sender's and removing it its sender's or the owner's
// (`chat-queue-store.ts`). The rows prove their tenant columns match the
// thread, with the thread's embedded-data scope, as turns do.
const chatQueueScopeCheck = (
  table:
    "chat_queued_messages" | "chat_kept_queued_messages" | "chat_queue_holds",
  { insert }: { insert: boolean },
) => sql`(
  ${insert ? sql`${userCheck} AND` : sql``}
  ${organizationCheck} AND
  (workspace_id IS NULL OR ${workspaceCheck}) AND
  EXISTS (
    SELECT 1 FROM chat_threads ct
    WHERE ct.id = ${sql.raw(table)}.thread_id
      AND ct.organization_id = ${sql.raw(table)}.organization_id
      AND ct.workspace_id IS NOT DISTINCT FROM ${sql.raw(table)}.workspace_id
      AND (
        cardinality(ct.data_workspace_ids) = 0
        OR ${workspaceArrayCheck(sql`ct.data_workspace_ids`)}
      )
      AND ${chatThreadWriterCheck}
  )
)`;

const fileChatThreadScopeCheck = sql`(
  ${userCheck} AND
  ${organizationCheck} AND
  ${workspaceCheck}
)`;

// Per-user mapping of an org-scoped template to its latest chat
// thread. Templates have no workspace, so the scope is user + org.
const templateChatThreadScopeCheck = sql`(
  ${userCheck} AND
  ${organizationCheck}
)`;

// Derived chat tables store only `thread_id` and derive all tenancy
// from their owning thread, so RLS joins `chat_threads` and applies
// the same scope the thread enforces. This is defence in depth:
// some search maintenance reads via the RLS-bypassing root connection
// and filters explicitly, but any stella-role reader is still held to
// the thread's own visibility.
const chatThreadEmbeddedDataCheck = workspaceArrayCheck(
  sql`ct.data_workspace_ids`,
);

const chatDerivedThreadScopeCheck = (
  threadIdSql: SQL,
  embeddedDataCheck = sql`(
    cardinality(ct.data_workspace_ids) = 0
    OR ${chatThreadEmbeddedDataCheck}
  )`,
) => sql`(
  EXISTS (
    SELECT 1 FROM chat_threads ct
    WHERE ct.id = ${threadIdSql}
      AND ct.user_id = (SELECT current_setting(
        '${sql.raw(SETTING_USER_ID)}', true
      ))
      AND ct.organization_id = (SELECT current_setting(
        '${sql.raw(SETTING_ORGANIZATION_ID)}', true
      ))
      AND (ct.workspace_id IS NULL OR ${workspaceAccessCheck(sql`ct.workspace_id`)})
      AND ${embeddedDataCheck}
  )
)`;

// Derived chat content its thread's readers see with it (the thread's files,
// what its local runs stored): the thread must be readable to the reader
// under the rule `chat_thread_select` applies, written out here so it does
// not rest on that policy. Writes keep `chatDerivedThreadScopeCheck`.
const chatDerivedThreadReadCheck = (threadIdSql: SQL) => sql`(
  EXISTS (
    SELECT 1 FROM chat_threads ct
    WHERE ct.id = ${threadIdSql}
      AND ct.organization_id = (SELECT current_setting(
        '${sql.raw(SETTING_ORGANIZATION_ID)}', true
      ))
      AND (
        ct.user_id = (SELECT current_setting(
          '${sql.raw(SETTING_USER_ID)}', true
        ))
        OR (
          ${chatThreadShareCheck(sql`ct.id`, sql`ct.workspace_id`)}
          AND (
            cardinality(ct.context_matter_ids) = 0
            OR ${workspaceArrayCheck(sql`ct.context_matter_ids`)}
          )
        )
      )
      AND (ct.workspace_id IS NULL OR ${workspaceAccessCheck(sql`ct.workspace_id`)})
      AND (
        cardinality(ct.data_workspace_ids) = 0
        OR ${workspaceArrayCheck(sql`ct.data_workspace_ids`)}
      )
  )
)`;

// Derived chat state a send itself writes and reads back (the files a
// message carries, the names its history holds, its compaction checkpoint):
// whoever may write the thread, its owner or a co-worker, under the thread's
// own matter and embedded-data scope.
const chatDerivedThreadWriteCheck = (threadIdSql: SQL) => sql`(
  EXISTS (
    SELECT 1 FROM chat_threads ct
    WHERE ct.id = ${threadIdSql}
      AND ct.organization_id = (SELECT current_setting(
        '${sql.raw(SETTING_ORGANIZATION_ID)}', true
      ))
      AND (ct.workspace_id IS NULL OR ${workspaceAccessCheck(sql`ct.workspace_id`)})
      AND (
        cardinality(ct.data_workspace_ids) = 0
        OR ${workspaceArrayCheck(sql`ct.data_workspace_ids`)}
      )
      AND ${chatThreadWriterCheck}
  )
)`;

const userFileScopeCheck = sql`(
  ${userCheck} AND
  ${chatDerivedThreadWriteCheck(sql`user_files.thread_id`)}
)`;

// A chat file goes when its uploader removes it, or with its thread, which only
// the thread's owner deletes: the owner may delete any member's file in it.
const userFileDeleteCheck = sql`(
  ${userFileScopeCheck} OR
  ${chatDerivedThreadScopeCheck(sql`user_files.thread_id`)}
)`;

// A chat file is read with its thread: by the thread's owner and by whoever a
// share of the thread covers. The owner and co-workers upload to a thread, so
// no clause names an uploader. Its uploader alone changes a file
// (`userFileScopeCheck`); `userFileDeleteCheck` says who deletes it.
const userFileReadCheck = chatDerivedThreadReadCheck(sql`user_files.thread_id`);

type EntityFeaturePolicyOptions = {
  columns: Record<string, p.AnyPgColumn>;
  references?: ReadonlyMap<p.AnyPgColumn, EntityReferenceClassification>;
};

const workspaceRowPolicies = (
  check: SQL,
  entityAccess: EntityFeaturePolicyOptions | undefined,
) => [
  ...(entityAccess === undefined
    ? []
    : entityFeaturePolicies(entityAccess.columns, entityAccess.references)),
  p.pgPolicy("workspace_select", {
    for: "select",
    to: stella,
    using: check,
  }),
  p.pgPolicy("workspace_insert", {
    for: "insert",
    to: stella,
    withCheck: check,
  }),
  p.pgPolicy("workspace_update", {
    for: "update",
    to: stella,
    using: check,
  }),
  p.pgPolicy("workspace_delete", {
    for: "delete",
    to: stella,
    using: check,
  }),
];

export const wsPolicies = (entityAccess?: EntityFeaturePolicyOptions) =>
  workspaceRowPolicies(workspaceCheck, entityAccess);

/**
 * Workspace policies for a table whose rows are reached only through a
 * workspace the transaction names in `app.workspace_ids`; membership alone
 * does not reach them. A caller in membership mode names the workspace first.
 */
export const namedWorkspacePolicies = (
  entityAccess?: EntityFeaturePolicyOptions,
) =>
  workspaceRowPolicies(
    sql`workspace_id = ANY((SELECT current_setting('${sql.raw(SETTING_WORKSPACE_IDS)}', true))::uuid[])`,
    entityAccess,
  );

const commentAuthorCheck = sql`author_id =
  (SELECT current_setting('${sql.raw(SETTING_USER_ID)}', true))`;

// The comment is read under its own policies, so a mention is written only by
// whoever wrote a comment they can still open.
const commentMentionAuthorCheck = sql`EXISTS (
  SELECT 1 FROM public.comments c
  WHERE c.id = comment_mentions.comment_id
    AND c.author_id =
      (SELECT current_setting('${sql.raw(SETTING_USER_ID)}', true))
)`;

// A comment in a chat thread belongs to no matter's rows, so the workspace
// policies never admit it; whoever reads the thread reads the comment.
const threadCommentCheck = sql`(
  workspace_id IS NULL AND ${chatDerivedThreadReadCheck(sql`comments.thread_id`)}
)`;

// The comment is read under its own policies, which hold its reader to the
// thread.
const threadCommentMentionCheck = sql`(
  workspace_id IS NULL AND EXISTS (
    SELECT 1 FROM public.comments c
    WHERE c.id = comment_mentions.comment_id AND c.workspace_id IS NULL
  )
)`;

// Written by whoever reads the thread, whatever their role in it, and only as
// their own: the author is named here as well as in the restrictive policies
// below, so this clause alone never admits another's comment. Which thread,
// message and author a written comment has never changes: the role may update
// only its words (`COMMENT_UPDATE_COLUMNS`).
const threadCommentWriteCheck = sql`(${commentAuthorCheck} AND ${threadCommentCheck})`;

type ThreadRowPoliciesOptions = {
  tableName: string;
  read: SQL;
  write: SQL;
};

/** The rows of no matter, for whoever reads their thread. */
const threadRowPolicies = ({
  tableName,
  read,
  write,
}: ThreadRowPoliciesOptions) => [
  p.pgPolicy(`${tableName}_thread_select`, {
    for: "select",
    to: stella,
    using: read,
  }),
  p.pgPolicy(`${tableName}_thread_insert`, {
    for: "insert",
    to: stella,
    withCheck: write,
  }),
  p.pgPolicy(`${tableName}_thread_update`, {
    for: "update",
    to: stella,
    using: write,
    withCheck: write,
  }),
  p.pgPolicy(`${tableName}_thread_delete`, {
    for: "delete",
    to: stella,
    using: write,
  }),
];

export const threadCommentPolicies = () =>
  threadRowPolicies({
    tableName: "comments",
    read: threadCommentCheck,
    write: threadCommentWriteCheck,
  });

export const threadCommentMentionPolicies = () =>
  threadRowPolicies({
    tableName: "comment_mentions",
    read: threadCommentMentionCheck,
    write: threadCommentMentionCheck,
  });

/**
 * Beside the workspace policies, which let everyone who can open the matter
 * read: a row is written, changed and deleted only by its author.
 */
const authorOnlyWritePolicies = (tableName: string, author: SQL) => [
  p.pgPolicy(`${tableName}_author_insert`, {
    as: "restrictive",
    for: "insert",
    to: stella,
    withCheck: author,
  }),
  p.pgPolicy(`${tableName}_author_update`, {
    as: "restrictive",
    for: "update",
    to: stella,
    using: author,
    withCheck: author,
  }),
  p.pgPolicy(`${tableName}_author_delete`, {
    as: "restrictive",
    for: "delete",
    to: stella,
    using: author,
  }),
];

export const commentAuthorPolicies = () =>
  authorOnlyWritePolicies("comments", commentAuthorCheck);

/** Kept text is written, replaced and deleted only by the person it is from. */
export const unsavedDocumentCopyAuthorPolicies = () =>
  authorOnlyWritePolicies(
    "unsaved_document_copies",
    sql`created_by =
  (SELECT current_setting('${sql.raw(SETTING_USER_ID)}', true))`,
  );

export const commentMentionAuthorPolicies = () =>
  authorOnlyWritePolicies("comment_mentions", commentMentionAuthorCheck);

/**
 * Workspace policies for a table that also holds model-derived content whose
 * provenance can reach outside its own matter. The named `uuid[]` column lists
 * every contributing matter; empty means none, the way a global chat thread
 * embeds no matter data. A non-empty value must stay a subset of the session's
 * accessible matters, exactly as `chat_threads.data_workspace_ids` and
 * `ai_memories.source_data_workspace_ids` enforce, so derived text stops being
 * readable once the actor loses access to a matter that fed it.
 */
export const wsDataScopePolicies = (sourceColumn: string) => {
  const column = sql.raw(sourceColumn);
  const check = sql`(
  ${workspaceCheck} AND
  (
    cardinality(${column}) = 0
    OR ${workspaceArrayCheck(column)}
  )
)`;
  return [
    p.pgPolicy("workspace_select", {
      for: "select",
      to: stella,
      using: check,
    }),
    p.pgPolicy("workspace_insert", {
      for: "insert",
      to: stella,
      withCheck: check,
    }),
    p.pgPolicy("workspace_update", {
      for: "update",
      to: stella,
      using: check,
    }),
    p.pgPolicy("workspace_delete", {
      for: "delete",
      to: stella,
      using: check,
    }),
  ];
};

const workspaceOrganizationCheck = sql`(
  ${workspaceCheck} AND ${organizationCheck}
)`;

/**
 * The same workspace-and-organization rule in the words other migrations
 * gave it, as `workspaceAccessCheck` explains.
 */
const WORKSPACE_ORGANIZATION_WORDINGS = {
  case: workspaceOrganizationCheck,
  or: sql`(
  ${workspaceAccessCheck(sql`workspace_id`, "or")} AND ${organizationCheck}
)`,
  organizationFirst: sql`(
  ${organizationCheck} AND ${workspaceCheck}
)`,
} as const;
type WorkspaceOrganizationWording =
  keyof typeof WORKSPACE_ORGANIZATION_WORDINGS;

/** Lets a worker write a table through the owner connection. */
export const ownerPolicy = (table: string) => {
  const isOwner = sql.raw(
    `current_user = (SELECT pg_catalog.pg_get_userbyid(relowner) FROM pg_catalog.pg_class WHERE oid = 'public.${table}'::regclass)`,
  );
  return p.pgPolicy(`${table}_owner`, {
    for: "all",
    to: "public",
    using: isOwner,
    withCheck: isOwner,
  });
};

/**
 * Workspace policies for tables that also persist an organization
 * discriminator. Requiring both scopes in every command prevents a valid
 * workspace pin from authorizing a row whose organization_id was corrupted or
 * supplied from another tenant.
 */
export const wsOrganizationPolicies = (
  tableName: string,
  entityAccess?: EntityFeaturePolicyOptions,
  wording: WorkspaceOrganizationWording = "case",
) => {
  const check = WORKSPACE_ORGANIZATION_WORDINGS[wording];
  return [
    ...(entityAccess === undefined
      ? []
      : entityFeaturePolicies(entityAccess.columns, entityAccess.references)),
    p.pgPolicy(`${tableName}_workspace_select`, {
      for: "select",
      to: stella,
      using: check,
    }),
    p.pgPolicy(`${tableName}_workspace_insert`, {
      for: "insert",
      to: stella,
      withCheck: check,
    }),
    p.pgPolicy(`${tableName}_workspace_update`, {
      for: "update",
      to: stella,
      using: check,
    }),
    p.pgPolicy(`${tableName}_workspace_delete`, {
      for: "delete",
      to: stella,
      using: check,
    }),
  ];
};

/**
 * Workspace policies for a table whose organization_id was added after rows
 * existed. Every new row must record its organization and match the
 * session's; a row written before the column carries none and stays reachable
 * through its workspace alone, so its history and pending work keep working.
 * Policy names match `wsPolicies`, which such a table used before.
 */
export const wsRecordedOrganizationPolicies = () => {
  const recordedOrganizationCheck = sql`(
  ${workspaceCheck} AND (organization_id IS NULL OR ${organizationCheck})
)`;
  return [
    p.pgPolicy("workspace_select", {
      for: "select",
      to: stella,
      using: recordedOrganizationCheck,
    }),
    p.pgPolicy("workspace_insert", {
      for: "insert",
      to: stella,
      withCheck: workspaceOrganizationCheck,
    }),
    p.pgPolicy("workspace_update", {
      for: "update",
      to: stella,
      using: recordedOrganizationCheck,
    }),
    p.pgPolicy("workspace_delete", {
      for: "delete",
      to: stella,
      using: recordedOrganizationCheck,
    }),
  ];
};

/** One rule in two wordings, as `workspaceAccessCheck` explains. */
const WORKSPACE_ORGANIZATION_USER_WORDINGS = {
  nested: sql`(
  ${userCheck} AND ${workspaceOrganizationCheck}
)`,
  flat: sql`(
  ${userCheck}
  AND ${workspaceAccessCheck(sql`workspace_id`, "caseWithoutAlias")}
  AND ${organizationCheck}
)`,
} as const;

/**
 * Workspace-and-organization rows that belong to one user: a timekeeper's own
 * decisions, never another member's, even through the `stella` role.
 */
export const wsOrganizationUserPolicies = (
  tableName: string,
  wording: keyof typeof WORKSPACE_ORGANIZATION_USER_WORDINGS = "nested",
) => {
  const check = WORKSPACE_ORGANIZATION_USER_WORDINGS[wording];
  return [
    p.pgPolicy(`${tableName}_user_select`, {
      for: "select",
      to: stella,
      using: check,
    }),
    p.pgPolicy(`${tableName}_user_insert`, {
      for: "insert",
      to: stella,
      withCheck: check,
    }),
    p.pgPolicy(`${tableName}_user_update`, {
      for: "update",
      to: stella,
      using: check,
    }),
    p.pgPolicy(`${tableName}_user_delete`, {
      for: "delete",
      to: stella,
      using: check,
    }),
  ];
};

const wsOrganizationSelectPolicy = (
  tableName: string,
  wording: WorkspaceOrganizationWording = "case",
) =>
  p.pgPolicy(`${tableName}_workspace_select`, {
    for: "select",
    to: stella,
    using: WORKSPACE_ORGANIZATION_WORDINGS[wording],
  });

/**
 * Restrictive denials for the two commands no root-owned table ever exposes to
 * the app role. A restrictive policy is AND-ed with every permissive one, so a
 * later migration that adds a permissive UPDATE/DELETE cannot silently unlock
 * mutation of a row the root writer owns.
 */
const wsOrganizationImmutableWritePolicies = (tableName: string) => [
  p.pgPolicy(`${tableName}_no_update`, {
    as: "restrictive",
    for: "update",
    to: stella,
    using: sql`false`,
  }),
  p.pgPolicy(`${tableName}_no_delete`, {
    as: "restrictive",
    for: "delete",
    to: stella,
    using: sql`false`,
  }),
];

/**
 * Tenant-scoped read access for root-owned history tables. Explicit restrictive
 * write policies keep the rows immutable even if a future permissive policy is
 * added accidentally.
 */
export const wsOrganizationReadOnlyPolicies = (
  tableName: string,
  wording?: WorkspaceOrganizationWording,
) => [
  wsOrganizationSelectPolicy(tableName, wording),
  p.pgPolicy(`${tableName}_no_insert`, {
    as: "restrictive",
    for: "insert",
    to: stella,
    withCheck: sql`false`,
  }),
  ...wsOrganizationImmutableWritePolicies(tableName),
];

/**
 * Root-owned table whose request row is created by the very transaction that
 * causes the work, and whose lifecycle after that insert stays root-writer
 * only.
 *
 * `requestShapeCheck` is the contract: it must pin every caller-controlled
 * request and lifecycle field, so the scoped role can write exactly the one
 * fresh shape the application enqueues and nothing else. It is
 * AND-ed with the same workspace + organization pin the table's read policy
 * uses, and UPDATE/DELETE stay denied, so a tenant can never advance, retry, or
 * re-attribute the row it requested.
 */
export const wsOrganizationScopedRequestPolicies = ({
  insertPolicyName,
  requestShapeCheck,
  tableName,
}: {
  insertPolicyName: string;
  requestShapeCheck: SQL;
  tableName: string;
}) => [
  wsOrganizationSelectPolicy(tableName),
  p.pgPolicy(insertPolicyName, {
    for: "insert",
    to: stella,
    withCheck: sql`(${workspaceOrganizationCheck} AND ${requestShapeCheck})`,
  }),
  ...wsOrganizationImmutableWritePolicies(tableName),
];

export const orgPolicies = () => [
  p.pgPolicy("organization_select", {
    for: "select",
    to: stella,
    using: organizationCheck,
  }),
  p.pgPolicy("organization_insert", {
    for: "insert",
    to: stella,
    withCheck: organizationCheck,
  }),
  p.pgPolicy("organization_update", {
    for: "update",
    to: stella,
    using: organizationCheck,
  }),
  p.pgPolicy("organization_delete", {
    for: "delete",
    to: stella,
    using: organizationCheck,
  }),
];

const organizationOwnedRowCheck = sql`(workspace_id IS NULL AND ${organizationCheck})`;

/**
 * Organization policies for the rows of a matter-scoped table that no matter
 * owns (`workspace_id IS NULL`): firm-wide rows, and rows owned by a client.
 * They sit beside the table's workspace policies, which keep authorizing the
 * matter rows exactly as before; a row with a matter never passes this one.
 */
export const organizationOwnedRowPolicies = (tableName: string) => [
  p.pgPolicy(`${tableName}_organization_select`, {
    for: "select",
    to: stella,
    using: organizationOwnedRowCheck,
  }),
  p.pgPolicy(`${tableName}_organization_insert`, {
    for: "insert",
    to: stella,
    withCheck: organizationOwnedRowCheck,
  }),
  p.pgPolicy(`${tableName}_organization_update`, {
    for: "update",
    to: stella,
    using: organizationOwnedRowCheck,
    withCheck: organizationOwnedRowCheck,
  }),
  p.pgPolicy(`${tableName}_organization_delete`, {
    for: "delete",
    to: stella,
    using: organizationOwnedRowCheck,
  }),
];

// One primary-key probe of rate_tables per row; that table's own RLS decides.
const rateTableOwnedEntryCheck = sql`(workspace_id IS NULL AND EXISTS (
  SELECT 1 FROM public.rate_tables rt
  WHERE rt.id = rate_entries.rate_table_id AND rt.workspace_id IS NULL
))`;

/**
 * A firm or client rate table's lines carry no matter. They are visible
 * exactly when their table is: the subquery reads `rate_tables` under its own
 * row-level security, so the table's organization check decides.
 */
export const rateTableOwnedEntryPolicies = () => [
  p.pgPolicy("rate_entries_owner_table_select", {
    for: "select",
    to: stella,
    using: rateTableOwnedEntryCheck,
  }),
  p.pgPolicy("rate_entries_owner_table_insert", {
    for: "insert",
    to: stella,
    withCheck: rateTableOwnedEntryCheck,
  }),
  p.pgPolicy("rate_entries_owner_table_update", {
    for: "update",
    to: stella,
    using: rateTableOwnedEntryCheck,
    withCheck: rateTableOwnedEntryCheck,
  }),
  p.pgPolicy("rate_entries_owner_table_delete", {
    for: "delete",
    to: stella,
    using: rateTableOwnedEntryCheck,
  }),
];

/**
 * A reader's own notes on shared material. Rows belong to the organization,
 * but a private one is the author's alone: the organization sees it only
 * once its author shares it, and only the author ever changes or removes it.
 */
export const authoredNotePolicies = () => [
  p.pgPolicy("organization_select", {
    for: "select",
    to: stella,
    using: sql`${organizationCheck} AND (visibility = 'shared' OR ${userCheck})`,
  }),
  p.pgPolicy("author_insert", {
    for: "insert",
    to: stella,
    withCheck: sql`${organizationCheck} AND ${userCheck}`,
  }),
  p.pgPolicy("author_update", {
    for: "update",
    to: stella,
    using: sql`${organizationCheck} AND ${userCheck}`,
  }),
  p.pgPolicy("author_delete", {
    for: "delete",
    to: stella,
    using: sql`${organizationCheck} AND ${userCheck}`,
  }),
];

/**
 * A reader's own notes, some of which belong to a matter. A note without a
 * workspace is an organization note exactly as in `authoredNotePolicies`; one
 * with a workspace is reachable only while the caller may open that matter
 * and `matterRowCheck` (the row the note sits on) admits it, so the matter's
 * walls bind every author, a shared note included. A new note checks
 * `matterRowHold` instead: the same test, holding the row until the insert's
 * transaction ends so the row cannot be deleted under a note being written.
 */
export const authoredOptionalMatterNotePolicies = ({
  matterRowCheck,
  matterRowHold,
}: {
  matterRowCheck: SQL;
  matterRowHold: SQL;
}) => {
  const scope = sql`${organizationCheck} AND (workspace_id IS NULL OR (${workspaceCheck} AND ${matterRowCheck}))`;
  const insertScope = sql`${organizationCheck} AND (workspace_id IS NULL OR (${workspaceCheck} AND ${matterRowHold}))`;
  return [
    p.pgPolicy("organization_select", {
      for: "select",
      to: stella,
      using: sql`${scope} AND (visibility = 'shared' OR ${userCheck})`,
    }),
    p.pgPolicy("author_insert", {
      for: "insert",
      to: stella,
      withCheck: sql`${insertScope} AND ${userCheck}`,
    }),
    p.pgPolicy("author_update", {
      for: "update",
      to: stella,
      using: sql`${scope} AND ${userCheck}`,
    }),
    p.pgPolicy("author_delete", {
      for: "delete",
      to: stella,
      using: sql`${scope} AND ${userCheck}`,
    }),
  ];
};

const organizationOptionalWorkspaceCheck = sql`(
  ${organizationCheck} AND
  (workspace_id IS NULL OR ${workspaceCheck})
)`;

/**
 * Organization-scoped rows whose optional workspace discriminator narrows
 * visibility when present. Global rows remain organization-visible; scoped
 * rows additionally require current workspace authorization.
 */
export const organizationOptionalWorkspacePolicies = (tableName: string) => [
  p.pgPolicy(`${tableName}_scope_select`, {
    for: "select",
    to: stella,
    using: organizationOptionalWorkspaceCheck,
  }),
  p.pgPolicy(`${tableName}_scope_insert`, {
    for: "insert",
    to: stella,
    withCheck: organizationOptionalWorkspaceCheck,
  }),
  p.pgPolicy(`${tableName}_scope_update`, {
    for: "update",
    to: stella,
    using: organizationOptionalWorkspaceCheck,
  }),
  p.pgPolicy(`${tableName}_scope_delete`, {
    for: "delete",
    to: stella,
    using: organizationOptionalWorkspaceCheck,
  }),
];

export const orgReadOnlyPolicies = (tableName: string) => [
  p.pgPolicy(`${tableName}_organization_select`, {
    for: "select",
    to: stella,
    using: organizationCheck,
  }),
  p.pgPolicy(`${tableName}_no_insert`, {
    as: "restrictive",
    for: "insert",
    to: stella,
    withCheck: sql`false`,
  }),
  p.pgPolicy(`${tableName}_no_update`, {
    as: "restrictive",
    for: "update",
    to: stella,
    using: sql`false`,
  }),
  p.pgPolicy(`${tableName}_no_delete`, {
    as: "restrictive",
    for: "delete",
    to: stella,
    using: sql`false`,
  }),
];

export const userPolicies = () => [
  p.pgPolicy("user_select", {
    for: "select",
    to: stella,
    using: userCheck,
  }),
  p.pgPolicy("user_insert", {
    for: "insert",
    to: stella,
    withCheck: userCheck,
  }),
  p.pgPolicy("user_update", {
    for: "update",
    to: stella,
    using: userCheck,
  }),
  p.pgPolicy("user_delete", {
    for: "delete",
    to: stella,
    using: userCheck,
  }),
];

const userOrganizationCheck = sql`(${userCheck} AND ${organizationCheck})`;

/** One rule in two wordings, as `workspaceAccessCheck` explains. */
const USER_ORGANIZATION_WORDINGS = {
  userFirst: userOrganizationCheck,
  organizationFirst: sql`(${organizationCheck} AND ${userCheck})`,
} as const;

/**
 * Rows addressed to one person about one organization's activity.
 *
 * The recipient is the access boundary, but the organization is pinned too:
 * somebody who belongs to several firms reaches only the rows their current
 * session's firm produced, so a handler that forgets the organization filter
 * still cannot leak one firm's activity into another firm's session. The
 * UPDATE policy re-checks on write as well, so a row cannot be moved between
 * recipients or firms.
 */
export const userOrganizationPolicies = (
  wording: keyof typeof USER_ORGANIZATION_WORDINGS = "userFirst",
) => {
  const check = USER_ORGANIZATION_WORDINGS[wording];
  return [
    p.pgPolicy("user_select", {
      for: "select",
      to: stella,
      using: check,
    }),
    p.pgPolicy("user_insert", {
      for: "insert",
      to: stella,
      withCheck: check,
    }),
    p.pgPolicy("user_update", {
      for: "update",
      to: stella,
      using: check,
      withCheck: check,
    }),
    p.pgPolicy("user_delete", {
      for: "delete",
      to: stella,
      using: check,
    }),
  ];
};

/**
 * A library item's usage counts. The request role reads the organization's
 * counts and marks an item for recounting when it records a use; only the
 * owning role (the scheduled recount, account and item deletion) writes the
 * counts or deletes a row, which the column grants in the migration enforce.
 */
export const libraryUsageItemPolicies = () => [
  p.pgPolicy("library_usage_items_organization_select", {
    for: "select",
    to: stella,
    using: organizationCheck,
  }),
  p.pgPolicy("library_usage_items_organization_insert", {
    for: "insert",
    to: stella,
    withCheck: organizationCheck,
  }),
  p.pgPolicy("library_usage_items_organization_update", {
    for: "update",
    to: stella,
    using: organizationCheck,
    withCheck: organizationCheck,
  }),
  p.pgPolicy("library_usage_items_no_stella_delete", {
    as: "restrictive",
    for: "delete",
    to: stella,
    using: sql`false`,
  }),
];

/**
 * One person's use of a library item. The request role only appends a use of
 * its own, in its own organization; nothing it runs can read who used what.
 * The owning role counts, expires and erases them.
 */
export const libraryUsageEventPolicies = () => [
  p.pgPolicy("library_usage_events_user_insert", {
    for: "insert",
    to: stella,
    withCheck: userOrganizationCheck,
  }),
];

// A notification that points at a chat is visible, and can be marked read,
// only while the recipient can still read that chat, which reaching its matter
// does not settle. One that points elsewhere into a matter follows access to
// that matter. Rows with no pointer keep the plain recipient and organization
// pins.
const notificationVisibleCheck = sql`(
  ${userOrganizationCheck} AND
  CASE WHEN entity_type = 'chat_thread'
    THEN ${chatDerivedThreadReadCheck(sql`notifications.entity_id::uuid`)}
    ELSE (workspace_id IS NULL OR ${workspaceCheck})
  END
)`;

export const notificationPolicies = () => [
  p.pgPolicy("user_select", {
    for: "select",
    to: stella,
    using: notificationVisibleCheck,
  }),
  p.pgPolicy("user_insert", {
    for: "insert",
    to: stella,
    withCheck: userOrganizationCheck,
  }),
  p.pgPolicy("user_update", {
    for: "update",
    to: stella,
    using: notificationVisibleCheck,
    withCheck: userOrganizationCheck,
  }),
  p.pgPolicy("user_delete", {
    for: "delete",
    to: stella,
    using: userOrganizationCheck,
  }),
];

// The person a mark is about owns it. The one they passed the item on to reads
// it too, since that is how the item reaches their list.
const inboxItemMarkReadCheck = sql`(
  ${organizationCheck}
  AND (workspace_id IS NULL OR ${workspaceCheck})
  AND (${userCheck} OR passed_on_to = (SELECT current_setting(
    '${sql.raw(SETTING_USER_ID)}', true
  )))
)`;
const inboxItemMarkWriteCheck = sql`(
  ${userOrganizationCheck} AND (workspace_id IS NULL OR ${workspaceCheck})
)`;

export const inboxItemMarkPolicies = (
  entityAccess: EntityFeaturePolicyOptions,
) => [
  ...entityFeaturePolicies(entityAccess.columns, entityAccess.references),
  p.pgPolicy("inbox_item_marks_select", {
    for: "select",
    to: stella,
    using: inboxItemMarkReadCheck,
  }),
  p.pgPolicy("inbox_item_marks_insert", {
    for: "insert",
    to: stella,
    withCheck: inboxItemMarkWriteCheck,
  }),
  p.pgPolicy("inbox_item_marks_update", {
    for: "update",
    to: stella,
    using: inboxItemMarkWriteCheck,
    withCheck: inboxItemMarkWriteCheck,
  }),
  p.pgPolicy("inbox_item_marks_delete", {
    for: "delete",
    to: stella,
    using: inboxItemMarkWriteCheck,
  }),
];

export const userFilePolicies = () => [
  p.pgPolicy("user_select", {
    for: "select",
    to: stella,
    using: userFileReadCheck,
  }),
  p.pgPolicy("user_insert", {
    for: "insert",
    to: stella,
    withCheck: userFileScopeCheck,
  }),
  p.pgPolicy("user_update", {
    for: "update",
    to: stella,
    using: userFileScopeCheck,
    withCheck: userFileScopeCheck,
  }),
  p.pgPolicy("user_delete", {
    for: "delete",
    to: stella,
    using: userFileDeleteCheck,
  }),
];

export const authUserPolicies = () => [
  p.pgPolicy("auth_user_select", {
    for: "select",
    to: stella,
    using: authUserVisibleCheck,
  }),
];

export const authOrganizationPolicies = () => [
  p.pgPolicy("auth_organization_select", {
    for: "select",
    to: stella,
    using: authOrganizationCheck,
  }),
];

export const authMemberPolicies = () => [
  p.pgPolicy("auth_member_select", {
    for: "select",
    to: stella,
    using: organizationCheck,
  }),
  p.pgPolicy("auth_member_update_last_active_workspace", {
    for: "update",
    to: stella,
    using: organizationCheck,
    withCheck: organizationCheck,
  }),
];

export const denyStellaAccessPolicies = () => [
  p.pgPolicy("auth_no_stella_access", {
    for: "all",
    to: stella,
    using: denyAllRows,
    withCheck: denyAllRows,
  }),
];

export const globalCaseLawPolicies = () => [
  p.pgPolicy("case_law_global_access", {
    for: "select",
    to: stella,
    using: allowAllRows,
  }),
  p.pgPolicy("case_law_ingestion_access", {
    for: "all",
    to: stellaIngestion,
    using: allowAllRows,
    withCheck: allowAllRows,
  }),
];

export const publicSanctionsReaderPolicies = () => [
  p.pgPolicy("public_sanctions_reader_access", {
    for: "select",
    to: stellaPublicSanctionsReader,
    using: allowAllRows,
  }),
];

/**
 * Row visibility for the public-law reader. Applied only to the relations in
 * the exact public-law column map; a policy without a grant would be dead
 * weight on any other table.
 */
export const publicLawReaderPolicies = () => [
  p.pgPolicy("public_law_reader_access", {
    for: "select",
    to: stellaPublicLawReader,
    using: allowAllRows,
  }),
];

/**
 * Row visibility for the analysis writer on the relation it also updates. The
 * column grants are what narrow the role; RLS only decides which rows it sees,
 * and a grant without a matching policy would return zero rows.
 */
export const caseLawAnalysisWriterPolicies = () => [
  p.pgPolicy("case_law_analysis_writer_read", {
    for: "select",
    to: stellaCaseLawAnalysisWriter,
    using: allowAllRows,
  }),
  p.pgPolicy("case_law_analysis_writer_write", {
    for: "update",
    to: stellaCaseLawAnalysisWriter,
    using: allowAllRows,
    withCheck: allowAllRows,
  }),
];

/**
 * Read-only counterpart for the relations the analysis writer only joins
 * against. Same reasoning as above: the SELECT grant restricts the columns,
 * this policy is what makes the granted rows visible at all.
 */
export const caseLawAnalysisWriterReadPolicies = () => [
  p.pgPolicy("case_law_analysis_writer_read", {
    for: "select",
    to: stellaCaseLawAnalysisWriter,
    using: allowAllRows,
  }),
];

/**
 * Row visibility for the analysis reader. Applied only to the relations in its
 * column map; the SELECT grants narrow the columns, this makes the rows visible.
 */
export const caseLawAnalysisReaderPolicies = () => [
  p.pgPolicy("case_law_analysis_reader_read", {
    for: "select",
    to: stellaCaseLawAnalysisReader,
    using: allowAllRows,
  }),
];

/** Decisions a redaction marked stay invisible to the analysis reader. */
export const caseLawAnalysisReaderDecisionPolicies = () => [
  p.pgPolicy("case_law_analysis_reader_read", {
    for: "select",
    to: stellaCaseLawAnalysisReader,
    using: sql`redacted_at IS NULL`,
  }),
];

/**
 * Row visibility for the corpus sample reader. Applied only to the relations in
 * its column map; the SELECT grants narrow the columns, this makes the rows
 * visible.
 */
export const corpusSampleReaderPolicies = () => [
  p.pgPolicy("corpus_sample_reader_read", {
    for: "select",
    to: stellaCorpusSampleReader,
    using: allowAllRows,
  }),
];

/**
 * Decisions a redaction marked stay invisible to the sample reader, even while
 * a failed object deletion leaves their storage keys set for retry.
 */
export const corpusSampleReaderDecisionPolicies = () => [
  p.pgPolicy("corpus_sample_reader_read", {
    for: "select",
    to: stellaCorpusSampleReader,
    using: sql`redacted_at IS NULL`,
  }),
];

// FORCE RLS applies to the table owner, which runs the definer the public
// citation reads call (`workCitationStream`): without this policy it reads an
// empty queue and every queued host's citations show. Only the owner gains
// SELECT; writers take the ingestion role.
export const citationHostReopenOwnerReadPolicy = () =>
  p.pgPolicy("case_law_citation_host_reopens_owner_select", {
    for: "select",
    to: "public",
    using: sql`current_user = (SELECT pg_catalog.pg_get_userbyid(relowner) FROM pg_catalog.pg_class WHERE oid = 'public.case_law_citation_host_reopens'::regclass)`,
  });

/** Case-law relations retain the v0.7.22 policy during the rollout window. */
export const publicCaseLawReaderPolicies = () => [
  p.pgPolicy("case_law_reader_access", {
    for: "select",
    to: stellaCaseLawReader,
    using: allowAllRows,
  }),
  ...publicLawReaderPolicies(),
];

/**
 * Corpus-upload intents contain object keys for payloads that may have been
 * redacted. They are operational recovery records, never application data:
 * only the ingestion role may read or mutate them; the root scheduler bypasses
 * RLS for bounded cleanup.
 */
export const caseLawIngestionOnlyPolicies = () => [
  p.pgPolicy("case_law_ingestion_access", {
    for: "all",
    to: stellaIngestion,
    using: allowAllRows,
    withCheck: allowAllRows,
  }),
];

const mcpConnectorVisibleCheck = sql`(
  organization_id IS NULL OR ${organizationCheck}
)`;

export const mcpConnectorPolicies = () => [
  p.pgPolicy("mcp_connector_select", {
    for: "select",
    to: stella,
    using: mcpConnectorVisibleCheck,
  }),
  p.pgPolicy("mcp_connector_insert", {
    for: "insert",
    to: stella,
    withCheck: organizationCheck,
  }),
  p.pgPolicy("mcp_connector_update", {
    for: "update",
    to: stella,
    using: organizationCheck,
  }),
  p.pgPolicy("mcp_connector_delete", {
    for: "delete",
    to: stella,
    using: organizationCheck,
  }),
];

const mcpOAuthClientCheck = sql`(
  ${organizationCheck} AND EXISTS (
  SELECT 1 FROM mcp_connectors mc
  WHERE mc.id = mcp_oauth_clients.connector_id
  )
)`;

export const mcpOAuthClientPolicies = () => [
  p.pgPolicy("mcp_oauth_client_select", {
    for: "select",
    to: stella,
    using: mcpOAuthClientCheck,
  }),
  p.pgPolicy("mcp_oauth_client_insert", {
    for: "insert",
    to: stella,
    withCheck: mcpOAuthClientCheck,
  }),
  p.pgPolicy("mcp_oauth_client_update", {
    for: "update",
    to: stella,
    using: mcpOAuthClientCheck,
  }),
  p.pgPolicy("mcp_oauth_client_delete", {
    for: "delete",
    to: stella,
    using: mcpOAuthClientCheck,
  }),
];

const mcpUserConnectionCheck = sql`(
  ${organizationCheck} AND ${userCheck}
)`;

export const mcpUserConnectionPolicies = () => [
  p.pgPolicy("mcp_user_connection_select", {
    for: "select",
    to: stella,
    using: mcpUserConnectionCheck,
  }),
  p.pgPolicy("mcp_user_connection_insert", {
    for: "insert",
    to: stella,
    withCheck: mcpUserConnectionCheck,
  }),
  p.pgPolicy("mcp_user_connection_update", {
    for: "update",
    to: stella,
    using: mcpUserConnectionCheck,
  }),
  p.pgPolicy("mcp_user_connection_delete", {
    for: "delete",
    to: stella,
    using: mcpUserConnectionCheck,
  }),
];

export const mcpOAuthStatePolicies = () => [
  p.pgPolicy("mcp_oauth_state_select", {
    for: "select",
    to: stella,
    using: mcpUserConnectionCheck,
  }),
  p.pgPolicy("mcp_oauth_state_insert", {
    for: "insert",
    to: stella,
    withCheck: mcpUserConnectionCheck,
  }),
  p.pgPolicy("mcp_oauth_state_update", {
    for: "update",
    to: stella,
    using: mcpUserConnectionCheck,
  }),
  p.pgPolicy("mcp_oauth_state_delete", {
    for: "delete",
    to: stella,
    using: mcpUserConnectionCheck,
  }),
];

// Organization-scoped like `orgPolicies`, with the update policy also
// checking the written row so a review cannot move to another organization.
export const mcpConnectorAuthorizationReviewPolicies = () => [
  p.pgPolicy("organization_select", {
    for: "select",
    to: stella,
    using: organizationCheck,
  }),
  p.pgPolicy("organization_insert", {
    for: "insert",
    to: stella,
    withCheck: organizationCheck,
  }),
  p.pgPolicy("organization_update", {
    for: "update",
    to: stella,
    using: organizationCheck,
    withCheck: organizationCheck,
  }),
  p.pgPolicy("organization_delete", {
    for: "delete",
    to: stella,
    using: organizationCheck,
  }),
];

// SharePoint (Microsoft Graph) delegated connections are per user+org, so
// their rows are visible only to the owning user within the active org —
// the same fail-closed shape as mcp_user_connections.
const sharepointConnectionCheck = sql`(
  ${organizationCheck} AND ${userCheck}
)`;

const sharepointConnectionsOwner = sql`current_user = (SELECT pg_catalog.pg_get_userbyid(relowner) FROM pg_catalog.pg_class WHERE oid = 'public.sharepoint_connections'::regclass)`;
const sharepointOAuthStateOwner = sql`current_user = (SELECT pg_catalog.pg_get_userbyid(relowner) FROM pg_catalog.pg_class WHERE oid = 'public.sharepoint_oauth_state'::regclass)`;

export const sharepointConnectionPolicies = () => [
  p.pgPolicy("sharepoint_connections_owner", {
    for: "all",
    to: "public",
    using: sharepointConnectionsOwner,
    withCheck: sharepointConnectionsOwner,
  }),
  p.pgPolicy("sharepoint_connection_select", {
    for: "select",
    to: stella,
    using: sharepointConnectionCheck,
  }),
  p.pgPolicy("sharepoint_connection_insert", {
    for: "insert",
    to: stella,
    withCheck: sharepointConnectionCheck,
  }),
  p.pgPolicy("sharepoint_connection_update", {
    for: "update",
    to: stella,
    using: sharepointConnectionCheck,
  }),
  p.pgPolicy("sharepoint_connection_delete", {
    for: "delete",
    to: stella,
    using: sharepointConnectionCheck,
  }),
];

export const sharepointOAuthStatePolicies = () => [
  p.pgPolicy("sharepoint_oauth_state_owner", {
    for: "all",
    to: "public",
    using: sharepointOAuthStateOwner,
    withCheck: sharepointOAuthStateOwner,
  }),
  p.pgPolicy("sharepoint_oauth_state_select", {
    for: "select",
    to: stella,
    using: sharepointConnectionCheck,
  }),
  p.pgPolicy("sharepoint_oauth_state_insert", {
    for: "insert",
    to: stella,
    withCheck: sharepointConnectionCheck,
  }),
  p.pgPolicy("sharepoint_oauth_state_update", {
    as: "restrictive",
    for: "update",
    to: stella,
    using: sql`false`,
    withCheck: sql`false`,
  }),
  p.pgPolicy("sharepoint_oauth_state_delete", {
    for: "delete",
    to: stella,
    using: sharepointConnectionCheck,
  }),
];

// Outbound actions act as one user outside stella: only that user in the
// active org reads, prepares, confirms or discards them. Previews inherit the
// owning thread's current matter and embedded-data scope. Row security is
// forced, so the owner role used by member offboarding has its own policy.
const outboundActionCheck = sql`(
  ${organizationCheck} AND ${userCheck} AND
  ${chatDerivedThreadWriteCheck(sql`outbound_actions.chat_thread_id`)}
)`;
const outboundActionOwnerCheck = sql`current_user = (SELECT pg_catalog.pg_get_userbyid(relowner) FROM pg_catalog.pg_class WHERE oid = 'public.outbound_actions'::regclass)`;

export const outboundActionPolicies = () => [
  p.pgPolicy("outbound_action_owner", {
    for: "all",
    to: "public",
    using: outboundActionOwnerCheck,
    withCheck: outboundActionOwnerCheck,
  }),
  p.pgPolicy("outbound_action_select", {
    for: "select",
    to: stella,
    using: outboundActionCheck,
  }),
  p.pgPolicy("outbound_action_insert", {
    for: "insert",
    to: stella,
    withCheck: outboundActionCheck,
  }),
  p.pgPolicy("outbound_action_update", {
    for: "update",
    to: stella,
    using: outboundActionCheck,
    withCheck: outboundActionCheck,
  }),
  p.pgPolicy("outbound_action_no_delete", {
    as: "restrictive",
    for: "delete",
    to: stella,
    using: sql`false`,
  }),
];

// A share of a chat thread. These policies must never read `chat_threads`:
// the thread's read policy reads this table, and a cycle between the two is
// an infinite-recursion error. `invited_by_user_id` is always the thread's
// owner (its trigger refuses any other), so the owner sees and manages the
// thread's shares by it. A named participant sees and removes (leaves) only
// the row naming them; a matter share is visible to whoever passes the
// workspace check for its matter, and only the owner removes it.
const chatThreadShareInviterCheck = sql`invited_by_user_id =
  (SELECT current_setting(
    '${sql.raw(SETTING_USER_ID)}', true
  ))`;

const chatThreadShareNamesReaderCheck = sql`(target_kind = 'member' AND ${userCheck})`;

const chatThreadShareVisibleCheck = sql`(
  ${organizationCheck} AND (
    ${chatThreadShareNamesReaderCheck}
    OR ${chatThreadShareInviterCheck}
    OR (target_kind = 'matter' AND ${workspaceCheck})
  )
)`;

const chatThreadShareDeleteCheck = sql`(
  ${organizationCheck} AND
  (${chatThreadShareNamesReaderCheck} OR ${chatThreadShareInviterCheck})
)`;

const chatThreadShareOwnerWriteCheck = sql`(
  ${organizationCheck} AND ${chatThreadShareInviterCheck}
)`;

// Row security is forced on this table, so its owner role (cascades, repairs)
// needs its own policy.
const chatThreadShareTableOwnerCheck = sql`current_user = (SELECT pg_catalog.pg_get_userbyid(relowner) FROM pg_catalog.pg_class WHERE oid = 'public.chat_thread_shares'::regclass)`;

export const chatThreadSharePolicies = () => [
  p.pgPolicy("chat_thread_share_owner", {
    for: "all",
    to: "public",
    using: chatThreadShareTableOwnerCheck,
    withCheck: chatThreadShareTableOwnerCheck,
  }),
  p.pgPolicy("chat_thread_share_select", {
    for: "select",
    to: stella,
    using: chatThreadShareVisibleCheck,
  }),
  p.pgPolicy("chat_thread_share_insert", {
    for: "insert",
    to: stella,
    withCheck: chatThreadShareOwnerWriteCheck,
  }),
  p.pgPolicy("chat_thread_share_update", {
    for: "update",
    to: stella,
    using: chatThreadShareOwnerWriteCheck,
    withCheck: chatThreadShareOwnerWriteCheck,
  }),
  p.pgPolicy("chat_thread_share_delete", {
    for: "delete",
    to: stella,
    using: chatThreadShareDeleteCheck,
  }),
];

// A reader's own read marker and pin of a thread shared with them: only that
// reader, in the active organization, reads or changes their row. The row
// holds ids and timestamps, never thread content; the handlers that read or
// write it require the thread to be readable in the same statement.
const chatThreadReaderStateCheck = sql`(${userCheck} AND ${organizationCheck})`;

// Row security is forced on this table, so its owner role (cascades, member
// offboarding) needs its own policy to reach other users' rows.
const chatThreadReaderStateTableOwnerCheck = sql`current_user = (SELECT pg_catalog.pg_get_userbyid(relowner) FROM pg_catalog.pg_class WHERE oid = 'public.chat_thread_reader_states'::regclass)`;

export const chatThreadReaderStatePolicies = () => [
  p.pgPolicy("chat_thread_reader_state_owner", {
    for: "all",
    to: "public",
    using: chatThreadReaderStateTableOwnerCheck,
    withCheck: chatThreadReaderStateTableOwnerCheck,
  }),
  p.pgPolicy("chat_thread_reader_state_select", {
    for: "select",
    to: stella,
    using: chatThreadReaderStateCheck,
  }),
  p.pgPolicy("chat_thread_reader_state_insert", {
    for: "insert",
    to: stella,
    withCheck: chatThreadReaderStateCheck,
  }),
  p.pgPolicy("chat_thread_reader_state_update", {
    for: "update",
    to: stella,
    using: chatThreadReaderStateCheck,
    withCheck: chatThreadReaderStateCheck,
  }),
  p.pgPolicy("chat_thread_reader_state_delete", {
    for: "delete",
    to: stella,
    using: chatThreadReaderStateCheck,
  }),
];

// Stored chat tool approval grants are per user+org: only the owning user in
// the active org reads, adds or removes them. A grant is never edited in
// place; changing one is a delete and a new insert.
const chatToolGrantCheck = sql`(
  ${organizationCheck} AND ${userCheck}
)`;

// Row security is forced on this table, so the owner role used by member
// offboarding needs its own policy to reach other users' rows.
const chatToolGrantOwnerCheck = sql`current_user = (SELECT pg_catalog.pg_get_userbyid(relowner) FROM pg_catalog.pg_class WHERE oid = 'public.chat_tool_grants'::regclass)`;

export const chatToolGrantPolicies = () => [
  p.pgPolicy("chat_tool_grant_owner", {
    for: "all",
    to: "public",
    using: chatToolGrantOwnerCheck,
    withCheck: chatToolGrantOwnerCheck,
  }),
  p.pgPolicy("chat_tool_grant_select", {
    for: "select",
    to: stella,
    using: chatToolGrantCheck,
  }),
  p.pgPolicy("chat_tool_grant_insert", {
    for: "insert",
    to: stella,
    withCheck: chatToolGrantCheck,
  }),
  p.pgPolicy("chat_tool_grant_delete", {
    for: "delete",
    to: stella,
    using: chatToolGrantCheck,
  }),
  p.pgPolicy("chat_tool_grant_no_update", {
    as: "restrictive",
    for: "update",
    to: stella,
    using: sql`false`,
  }),
];

// A chat limit reminder is the member's own: only they set, read or cancel
// it in the active org. Moving the time is a delete and a new insert.
const chatLimitReminderCheck = sql`(
  ${organizationCheck} AND ${userCheck}
)`;

// Row security is forced on this table, so the owner role the reminder sweep
// and member offboarding use needs its own policy to reach every row.
const chatLimitReminderOwnerCheck = sql`current_user = (SELECT pg_catalog.pg_get_userbyid(relowner) FROM pg_catalog.pg_class WHERE oid = 'public.chat_limit_reminders'::regclass)`;

export const chatLimitReminderPolicies = () => [
  p.pgPolicy("chat_limit_reminder_owner", {
    for: "all",
    to: "public",
    using: chatLimitReminderOwnerCheck,
    withCheck: chatLimitReminderOwnerCheck,
  }),
  p.pgPolicy("chat_limit_reminder_select", {
    for: "select",
    to: stella,
    using: chatLimitReminderCheck,
  }),
  p.pgPolicy("chat_limit_reminder_insert", {
    for: "insert",
    to: stella,
    withCheck: chatLimitReminderCheck,
  }),
  p.pgPolicy("chat_limit_reminder_delete", {
    for: "delete",
    to: stella,
    using: chatLimitReminderCheck,
  }),
  p.pgPolicy("chat_limit_reminder_no_update", {
    as: "restrictive",
    for: "update",
    to: stella,
    using: sql`false`,
  }),
];

// Stored browser site approvals follow the tool grants: per user+org, never
// edited in place, and reachable by the owner role for member offboarding.
const chatBrowserSiteGrantOwnerCheck = sql`current_user = (SELECT pg_catalog.pg_get_userbyid(relowner) FROM pg_catalog.pg_class WHERE oid = 'public.chat_browser_site_grants'::regclass)`;

export const chatBrowserSiteGrantPolicies = () => [
  p.pgPolicy("chat_browser_site_grant_owner", {
    for: "all",
    to: "public",
    using: chatBrowserSiteGrantOwnerCheck,
    withCheck: chatBrowserSiteGrantOwnerCheck,
  }),
  p.pgPolicy("chat_browser_site_grant_select", {
    for: "select",
    to: stella,
    using: chatToolGrantCheck,
  }),
  p.pgPolicy("chat_browser_site_grant_insert", {
    for: "insert",
    to: stella,
    withCheck: chatToolGrantCheck,
  }),
  p.pgPolicy("chat_browser_site_grant_delete", {
    for: "delete",
    to: stella,
    using: chatToolGrantCheck,
  }),
  p.pgPolicy("chat_browser_site_grant_no_update", {
    as: "restrictive",
    for: "update",
    to: stella,
    using: sql`false`,
  }),
];

// What a member lets an agent on their computer do follows the tool grants:
// per user+org, never edited in place, and reachable by the owner role for
// member offboarding.
const chatAgentPermissionOwnerCheck = sql`current_user = (SELECT pg_catalog.pg_get_userbyid(relowner) FROM pg_catalog.pg_class WHERE oid = 'public.chat_agent_permissions'::regclass)`;

export const chatAgentPermissionPolicies = () => [
  p.pgPolicy("chat_agent_permission_owner", {
    for: "all",
    to: "public",
    using: chatAgentPermissionOwnerCheck,
    withCheck: chatAgentPermissionOwnerCheck,
  }),
  p.pgPolicy("chat_agent_permission_select", {
    for: "select",
    to: stella,
    using: chatToolGrantCheck,
  }),
  p.pgPolicy("chat_agent_permission_insert", {
    for: "insert",
    to: stella,
    withCheck: chatToolGrantCheck,
  }),
  p.pgPolicy("chat_agent_permission_delete", {
    for: "delete",
    to: stella,
    using: chatToolGrantCheck,
  }),
  p.pgPolicy("chat_agent_permission_no_update", {
    as: "restrictive",
    for: "update",
    to: stella,
    using: sql`false`,
  }),
];

// Research notes about a website are the member's own in the active org, like
// their website approvals. Unlike an approval a note is edited in place: a
// confirmation moves its time and a replacement rewrites its text. The owner
// role reaches every row for member offboarding.
const chatBrowserSiteNoteCheck = sql`(
  ${organizationCheck} AND ${userCheck}
)`;

const chatBrowserSiteNoteOwnerCheck = sql`current_user = (SELECT pg_catalog.pg_get_userbyid(relowner) FROM pg_catalog.pg_class WHERE oid = 'public.chat_browser_site_notes'::regclass)`;

export const chatBrowserSiteNotePolicies = () => [
  p.pgPolicy("chat_browser_site_note_owner", {
    for: "all",
    to: "public",
    using: chatBrowserSiteNoteOwnerCheck,
    withCheck: chatBrowserSiteNoteOwnerCheck,
  }),
  p.pgPolicy("chat_browser_site_note_select", {
    for: "select",
    to: stella,
    using: chatBrowserSiteNoteCheck,
  }),
  p.pgPolicy("chat_browser_site_note_insert", {
    for: "insert",
    to: stella,
    withCheck: chatBrowserSiteNoteCheck,
  }),
  p.pgPolicy("chat_browser_site_note_update", {
    for: "update",
    to: stella,
    using: chatBrowserSiteNoteCheck,
    withCheck: chatBrowserSiteNoteCheck,
  }),
  p.pgPolicy("chat_browser_site_note_delete", {
    for: "delete",
    to: stella,
    using: chatBrowserSiteNoteCheck,
  }),
];

const workspaceViewTemplateCheck = sql`(
  ${organizationCheck} AND ${userCheck}
)`;

export const workspaceViewTemplatePolicies = () => [
  p.pgPolicy("workspace_view_template_select", {
    for: "select",
    to: stella,
    using: workspaceViewTemplateCheck,
  }),
  p.pgPolicy("workspace_view_template_insert", {
    for: "insert",
    to: stella,
    withCheck: workspaceViewTemplateCheck,
  }),
  p.pgPolicy("workspace_view_template_update", {
    for: "update",
    to: stella,
    using: workspaceViewTemplateCheck,
    withCheck: workspaceViewTemplateCheck,
  }),
  p.pgPolicy("workspace_view_template_delete", {
    for: "delete",
    to: stella,
    using: workspaceViewTemplateCheck,
  }),
];

const savedSearchCheck = sql`(
  ${organizationCheck} AND ${userCheck}
)`;

export const savedSearchPolicies = () => [
  p.pgPolicy("saved_search_select", {
    for: "select",
    to: stella,
    using: savedSearchCheck,
  }),
  p.pgPolicy("saved_search_insert", {
    for: "insert",
    to: stella,
    withCheck: savedSearchCheck,
  }),
  p.pgPolicy("saved_search_update", {
    for: "update",
    to: stella,
    using: savedSearchCheck,
    withCheck: savedSearchCheck,
  }),
  p.pgPolicy("saved_search_delete", {
    for: "delete",
    to: stella,
    using: savedSearchCheck,
  }),
];

const entityViewCheck = sql`(${organizationCheck} AND ${userCheck})`;
export const entityViewPolicies = () => [
  p.pgPolicy("entity_view_select", {
    for: "select",
    to: stella,
    using: entityViewCheck,
  }),
  p.pgPolicy("entity_view_insert", {
    for: "insert",
    to: stella,
    withCheck: entityViewCheck,
  }),
  p.pgPolicy("entity_view_update", {
    for: "update",
    to: stella,
    using: entityViewCheck,
    withCheck: entityViewCheck,
  }),
  p.pgPolicy("entity_view_delete", {
    for: "delete",
    to: stella,
    using: entityViewCheck,
  }),
];

/**
 * A bound skill is reachable only through its binding: a matter-bound one
 * where the caller reaches that matter, a client-bound one where the caller
 * reaches at least one matter of that client (`workspaces.client_id`). An
 * unbound skill has both columns null. `table` qualifies the skill's columns
 * (`agent_skills` in its own policies, `s` in a child's subquery).
 */
// sql-perf-allow: bounded by one skill row; the client probe uses workspaces_org_client_id_idx and runs only for client-bound skills
const agentSkillBindingReachCheck = (table: string) => sql`(
  (${sql.raw(table)}.bound_workspace_id IS NULL
    OR ${workspaceAccessCheck(sql.raw(`${table}.bound_workspace_id`))})
  AND (${sql.raw(table)}.bound_client_id IS NULL OR EXISTS (
    SELECT 1
    FROM workspaces bound_matter
    WHERE bound_matter.organization_id = ${sql.raw(table)}.organization_id
      AND bound_matter.client_id = ${sql.raw(table)}.bound_client_id
      AND ${workspaceAccessCheck(sql`bound_matter.id`)}
  ))
)`;

/** The tiers of `agent_skill_has_tier`, which reads the grants. */
type AgentSkillTier = "view" | "edit" | "admin";

const agentSkillHasTier = (table: string, tier: AgentSkillTier) =>
  sql`public.agent_skill_has_tier(${sql.raw(table)}.organization_id, ${sql.raw(table)}.id, '${sql.raw(tier)}')`;

/** The session user wrote the skill. */
const agentSkillAuthorCheck = (
  table: string,
) => sql`${sql.raw(table)}.user_id = (SELECT current_setting(
  '${sql.raw(SETTING_USER_ID)}', true
))`;

/**
 * Who may see a skill: whoever a grant lets view a team skill, and the author
 * of a private one, where they reach its binding.
 */
const agentSkillViewRule = (table: string) => sql`(
  (
    (${sql.raw(table)}.scope = 'team' AND (
      (${sql.raw(table)}.publication = 'published' AND ${agentSkillHasTier(table, "view")})
      OR ${agentSkillHasTier(table, "edit")}
    ))
    OR (${sql.raw(table)}.scope = 'private' AND ${agentSkillAuthorCheck(table)})
  )
  AND ${agentSkillBindingReachCheck(table)}
)`;

// Both SELECT and UPDATE check the new team row before its AFTER trigger
// grants the author Admin. The stable predicate sees the old private row
// only during that statement. Later access depends on the grants alone.
const sharingOwnPublication = sql`(
  scope = 'team' AND publication = 'published'
  AND ${agentSkillAuthorCheck("agent_skills")}
  AND public.agent_skill_sharing_source(id, bound_workspace_id, bound_client_id)
  AND ${agentSkillBindingReachCheck("agent_skills")}
)`;

const agentSkillVisibleCheck = sql`(
  ${organizationCheck} AND (${agentSkillViewRule("agent_skills")} OR ${sharingOwnPublication})
)`;

const organizationManagementRoleValues = sql.raw(
  ORGANIZATION_MANAGEMENT_ROLES.map((role) => `'${role}'`).join(", "),
);

/** The session user holds a management role in the session organization. */
export const organizationManagerCheck = sql`EXISTS (
  SELECT 1
  FROM member m
  WHERE m.organization_id = (SELECT current_setting(
      '${sql.raw(SETTING_ORGANIZATION_ID)}', true
    ))
    AND m.user_id = (SELECT current_setting(
      '${sql.raw(SETTING_USER_ID)}', true
    ))
    AND m.role IN (${organizationManagementRoleValues})
)`;

const managementWritePolicies = (readCheck: SQL) => [
  p.pgPolicy("organization_select", {
    for: "select",
    to: stella,
    using: readCheck,
  }),
  p.pgPolicy("admin_insert", {
    for: "insert",
    to: stella,
    withCheck: sql`${organizationCheck} AND ${organizationManagerCheck}`,
  }),
  p.pgPolicy("admin_update", {
    for: "update",
    to: stella,
    using: sql`${organizationCheck} AND ${organizationManagerCheck}`,
    withCheck: sql`${organizationCheck} AND ${organizationManagerCheck}`,
  }),
  p.pgPolicy("admin_delete", {
    for: "delete",
    to: stella,
    using: sql`${organizationCheck} AND ${organizationManagerCheck}`,
  }),
];

export const billingGuidelinePolicies = () =>
  managementWritePolicies(organizationCheck);

const organizationMemberCheck = sql`${organizationCheck} AND EXISTS (
    SELECT 1 FROM member m
    WHERE m.organization_id = (SELECT current_setting('${sql.raw(SETTING_ORGANIZATION_ID)}', true))
      AND m.user_id = (SELECT current_setting('${sql.raw(SETTING_USER_ID)}', true))
  )`;

export const organizationGroupPolicies = () =>
  managementWritePolicies(organizationMemberCheck);

// Internal work is visible to its owner and approvers, never every org member.
const internalTimeEntryAccessCheck = sql`(
  activity_group = '${sql.raw(TIME_ENTRY_ACTIVITY_GROUP.INTERNAL)}'
  AND EXISTS (
    SELECT 1 FROM member m
    WHERE m.organization_id = time_entries.organization_id
      AND m.user_id = (SELECT current_setting('${sql.raw(SETTING_USER_ID)}', true))
      AND (time_entries.user_id = (SELECT current_setting('${sql.raw(SETTING_USER_ID)}', true))
        OR time_entries.approver_user_id = (SELECT current_setting('${sql.raw(SETTING_USER_ID)}', true))
        OR m.role IN (${organizationManagementRoleValues}))
  )
)`;

const timeEntryAccessCheck = sql`(${organizationCheck} AND (
  (activity_group = '${sql.raw(TIME_ENTRY_ACTIVITY_GROUP.CLIENT)}' AND ${workspaceCheck})
  OR ${internalTimeEntryAccessCheck}
))`;
const timeEntryInsertCheck = sql`(${timeEntryAccessCheck} AND (
  activity_group = '${sql.raw(TIME_ENTRY_ACTIVITY_GROUP.CLIENT)}' OR ${userCheck}
))`;

export const timeEntryPolicies = () => [
  p.pgPolicy("time_entries_workspace_select", {
    for: "select",
    to: stella,
    using: timeEntryAccessCheck,
  }),
  p.pgPolicy("time_entries_workspace_insert", {
    for: "insert",
    to: stella,
    withCheck: timeEntryInsertCheck,
  }),
  p.pgPolicy("time_entries_workspace_update", {
    for: "update",
    to: stella,
    using: timeEntryAccessCheck,
    withCheck: timeEntryAccessCheck,
  }),
  p.pgPolicy("time_entries_workspace_delete", {
    for: "delete",
    to: stella,
    using: timeEntryAccessCheck,
  }),
];

/**
 * Who may write a skill (`table` qualifies its columns):
 * - `insert`: owners and admins add a team skill, and any member one bound to
 *   a matter. The new row has no grants yet; its trigger writes them.
 * - `edit` and `admin`: whoever a grant gives that tier on a team skill.
 *   Owners and admins hold both without a grant.
 * - a private skill: its author, and only a manager may bind one to a client.
 * Every write also needs the binding's reach, so nobody writes a skill they
 * could not read. Members who can see a team skill propose and comment on it
 * through the child tables instead.
 */
const agentSkillWriteRule = (
  table: string,
  write: "insert" | Exclude<AgentSkillTier, "view">,
) => {
  const column = (name: string) => sql.raw(`${table}.${name}`);
  const team =
    write === "insert"
      ? sql`(
        ${organizationManagerCheck}
        OR (${column("bound_workspace_id")} IS NOT NULL AND ${agentSkillAuthorCheck(table)})
      )`
      : agentSkillHasTier(table, write);
  return sql`(
    (
      (${column("scope")} = 'team' AND ${team})
      OR (${column("scope")} = 'private' AND ${agentSkillAuthorCheck(table)} AND (
        ${column("bound_client_id")} IS NULL OR ${organizationManagerCheck}
      ))
    )
    AND ${agentSkillBindingReachCheck(table)}
  )`;
};

/**
 * What the session user may write on an `agent_skills` row, as a condition
 * for queries: the rule of the row's own policies.
 */
export const agentSkillWriteCondition = (
  tier: Exclude<AgentSkillTier, "view">,
): SQL => agentSkillWriteRule("agent_skills", tier);

const skillGrantOwner = sql`current_user = (SELECT pg_catalog.pg_get_userbyid(relowner) FROM pg_catalog.pg_class WHERE oid = 'public.agent_skill_grants'::regclass)`;

/** An admin of the skill manages its grants, a manager those on all skills. */
// sql-perf-allow: bounded by one grant row; the probe seeks its skill by agent_skills_pkey
const skillGrantWriteCheck = sql`(${organizationCheck} AND (
  (skill_id IS NULL AND ${organizationManagerCheck})
  OR EXISTS (
    SELECT 1 FROM agent_skills s
    WHERE s.id = agent_skill_grants.skill_id
      AND s.organization_id = agent_skill_grants.organization_id
      AND s.scope = 'team'
      AND ${agentSkillWriteRule("s", "admin")}
  )
))`;

// The owner runs the insert trigger and the online backfill. Application
// readers never need to look back through a skill's own policies.
export const agentSkillGrantPolicies = () => [
  p.pgPolicy("skill_grant_owner", {
    for: "all",
    to: "public",
    using: skillGrantOwner,
    withCheck: skillGrantOwner,
  }),
  p.pgPolicy("skill_grant_select", {
    for: "select",
    to: stella,
    using: organizationMemberCheck,
  }),
  p.pgPolicy("skill_grant_insert", {
    for: "insert",
    to: stella,
    withCheck: sql`(${skillGrantWriteCheck} AND created_by = (SELECT current_setting(
      '${sql.raw(SETTING_USER_ID)}', true
    )))`,
  }),
  p.pgPolicy("skill_grant_update", {
    for: "update",
    to: stella,
    using: skillGrantWriteCheck,
    withCheck: skillGrantWriteCheck,
  }),
  // From this policy on a missing default grant is somebody's decision: the
  // repair that adds the defaults reads this policy and stops.
  p.pgPolicy("skill_grant_delete", {
    for: "delete",
    to: stella,
    using: skillGrantWriteCheck,
  }),
];

const agentSkillWriteCheck = sql`(
  ${organizationCheck} AND ${agentSkillWriteRule("agent_skills", "edit")}
)`;

const agentSkillInsertCheck = sql`(
  ${organizationCheck} AND ${agentSkillWriteRule("agent_skills", "insert")} AND ${userCheck}
)`;

/**
 * Published resources and citations are
 * visible to whoever can see the skill. The rule is stated here rather than inherited from
 * the `agent_skills` select policy, so a change to that policy cannot widen
 * a child table. `tableName` is needed because the correlated subquery must
 * compare against the child row's own organization column.
 */
const agentSkillChildVisibleCheck = (tableName: string) => sql`(
  ${organizationCheck} AND EXISTS (
    SELECT 1
    FROM agent_skills s
    WHERE s.id = ${sql.raw(tableName)}.skill_id
      AND s.organization_id = ${sql.raw(tableName)}.organization_id
      AND ${agentSkillViewRule("s")}
  )
)`;

const agentSkillChildWriteCheck = (table: string) => sql`(
  ${organizationCheck} AND EXISTS (
    SELECT 1 FROM agent_skills s
    WHERE s.id = ${sql.raw(table)}.skill_id
      AND s.organization_id = ${sql.raw(table)}.organization_id
      AND ${agentSkillWriteRule("s", "edit")}
  )
)`;

const agentSkillCitationOwner = sql`current_user = (SELECT pg_catalog.pg_get_userbyid(relowner) FROM pg_catalog.pg_class WHERE oid = 'public.agent_skill_citations'::regclass)`;

export const agentSkillCitationPolicies = () => [
  p.pgPolicy("agent_skill_citation_owner", {
    for: "all",
    to: "public",
    using: agentSkillCitationOwner,
    withCheck: agentSkillCitationOwner,
  }),
  p.pgPolicy("agent_skill_citation_select", {
    for: "select",
    to: stella,
    using: agentSkillChildVisibleCheck("agent_skill_citations"),
  }),
  p.pgPolicy("agent_skill_citation_insert", {
    for: "insert",
    to: stella,
    withCheck: agentSkillChildWriteCheck("agent_skill_citations"),
  }),
  p.pgPolicy("agent_skill_citation_delete", {
    for: "delete",
    to: stella,
    using: agentSkillChildWriteCheck("agent_skill_citations"),
  }),
];

const skillBuildOwner = sql`current_user = (SELECT pg_catalog.pg_get_userbyid(relowner) FROM pg_catalog.pg_class WHERE oid = 'public.skill_builds'::regclass)`;
/** Only the author, with edit access to any skill the build made. */
// sql-perf-allow: bounded by the author's own builds; the probe seeks each skill by agent_skills_pkey
const skillBuildCheck = sql`(
  ${organizationCheck} AND ${userCheck}
  AND (skill_id IS NULL OR EXISTS (
    SELECT 1 FROM agent_skills s
    WHERE s.id = skill_builds.skill_id
      AND s.organization_id = skill_builds.organization_id
      AND ${agentSkillWriteRule("s", "edit")}
  ))
)`;
/** A build joins only its author's own chat, and a skill `skillRule` allows. */
// sql-perf-allow: bounded by one build row; the probes seek its chat by chat_threads_pkey and its skill by agent_skills_pkey
const skillBuildWriteCheck = sql`(
  ${organizationCheck} AND ${userCheck}
  AND (thread_id IS NULL OR EXISTS (
    SELECT 1 FROM chat_threads ct
    WHERE ct.id = skill_builds.thread_id
      AND ct.organization_id = skill_builds.organization_id
      AND ct.user_id = skill_builds.user_id
  ))
  AND (skill_id IS NULL OR EXISTS (
    SELECT 1 FROM agent_skills s
    WHERE s.id = skill_builds.skill_id
      AND s.organization_id = skill_builds.organization_id
      AND ${agentSkillWriteRule("s", "edit")}
  ))
)`;

export const skillBuildPolicies = () => [
  // The cleanup trigger and the aggregate check state run as the owner.
  p.pgPolicy("skill_build_owner", {
    for: "all",
    to: "public",
    using: skillBuildOwner,
    withCheck: skillBuildOwner,
  }),
  p.pgPolicy("skill_build_select", {
    for: "select",
    to: stella,
    using: skillBuildCheck,
  }),
  p.pgPolicy("skill_build_insert", {
    for: "insert",
    to: stella,
    // A build counts in the skill's check state, so its editors add one.
    withCheck: skillBuildWriteCheck,
  }),
  p.pgPolicy("skill_build_update", {
    for: "update",
    to: stella,
    using: skillBuildCheck,
    withCheck: skillBuildWriteCheck,
  }),
  p.pgPolicy("skill_build_delete", {
    for: "delete",
    to: stella,
    using: skillBuildCheck,
  }),
];

const skillBlindTestOwner = sql`current_user = (SELECT pg_catalog.pg_get_userbyid(relowner) FROM pg_catalog.pg_class WHERE oid = 'public.skill_blind_tests'::regclass)`;
/**
 * The author alone, while they can open the matter and edit the
 * skill, whose text a finished test quotes. The skill's own policy decides,
 * so a deleted skill's tests are nobody's until the sweep removes them.
 */
const skillBlindTestCheck = sql`(
  ${organizationCheck} AND ${userCheck} AND ${workspaceCheck}
  AND EXISTS (
    SELECT 1 FROM agent_skills s
    WHERE s.id = skill_blind_tests.skill_id
      AND s.organization_id = skill_blind_tests.organization_id
      AND ${agentSkillWriteRule("s", "edit")}
  )
)`;

export const skillBlindTestPolicies = () => [
  // The expiry sweep and the account deletion run as the owner.
  p.pgPolicy("skill_blind_test_owner", {
    for: "all",
    to: "public",
    using: skillBlindTestOwner,
    withCheck: skillBlindTestOwner,
  }),
  p.pgPolicy("skill_blind_test_select", {
    for: "select",
    to: stella,
    using: skillBlindTestCheck,
  }),
  p.pgPolicy("skill_blind_test_insert", {
    for: "insert",
    to: stella,
    withCheck: skillBlindTestCheck,
  }),
  p.pgPolicy("skill_blind_test_update", {
    for: "update",
    to: stella,
    using: skillBlindTestCheck,
    withCheck: skillBlindTestCheck,
  }),
  p.pgPolicy("skill_blind_test_delete", {
    for: "delete",
    to: stella,
    using: skillBlindTestCheck,
  }),
];

// Child policies read the parent under this same rule. A scoped connection
// can outlive membership, including for a private skill without a matter.
const privateSkillMembership = sql`(scope <> 'private' OR (${organizationMemberCheck}))`;

export const agentSkillPolicies = () => [
  p.pgPolicy("agent_skill_private_membership", {
    as: "restrictive",
    for: "all",
    to: stella,
    using: privateSkillMembership,
    withCheck: privateSkillMembership,
  }),
  p.pgPolicy("agent_skill_select", {
    for: "select",
    to: stella,
    using: agentSkillVisibleCheck,
  }),
  p.pgPolicy("agent_skill_insert", {
    for: "insert",
    to: stella,
    withCheck: agentSkillInsertCheck,
  }),
  p.pgPolicy("agent_skill_update", {
    for: "update",
    to: stella,
    using: agentSkillWriteCheck,
    withCheck: sql`(${agentSkillWriteCheck} OR (${organizationCheck} AND ${sharingOwnPublication}))`,
  }),
  p.pgPolicy("agent_skill_delete", {
    for: "delete",
    to: stella,
    using: sql`(
      ${organizationCheck} AND ${agentSkillWriteRule("agent_skills", "admin")}
    )`,
  }),
];

export const agentSkillResourcePolicies = () => [
  p.pgPolicy("agent_skill_resource_select", {
    for: "select",
    to: stella,
    using: agentSkillChildVisibleCheck("agent_skill_resources"),
  }),
  p.pgPolicy("agent_skill_resource_insert", {
    for: "insert",
    to: stella,
    withCheck: agentSkillChildWriteCheck("agent_skill_resources"),
  }),
  p.pgPolicy("agent_skill_resource_update", {
    for: "update",
    to: stella,
    using: agentSkillChildWriteCheck("agent_skill_resources"),
    withCheck: agentSkillChildWriteCheck("agent_skill_resources"),
  }),
  p.pgPolicy("agent_skill_resource_delete", {
    for: "delete",
    to: stella,
    using: agentSkillChildWriteCheck("agent_skill_resources"),
  }),
];

/**
 * A draft is readable by whoever can see its skill and written by whoever may
 * edit it, like the skill's own files. Discarding or publishing empties it;
 * the row itself goes only with the skill, so nothing may delete it.
 */
export const agentSkillDraftPolicies = () => [
  p.pgPolicy("agent_skill_draft_select", {
    for: "select",
    to: stella,
    using: agentSkillChildWriteCheck("agent_skill_drafts"),
  }),
  p.pgPolicy("agent_skill_draft_insert", {
    for: "insert",
    to: stella,
    withCheck: agentSkillChildWriteCheck("agent_skill_drafts"),
  }),
  p.pgPolicy("agent_skill_draft_update", {
    for: "update",
    to: stella,
    using: agentSkillChildWriteCheck("agent_skill_drafts"),
    withCheck: agentSkillChildWriteCheck("agent_skill_drafts"),
  }),
];

const agentSkillDraftFileOwnerCheck = sql`current_user = (SELECT pg_catalog.pg_get_userbyid(relowner) FROM pg_catalog.pg_class WHERE oid = 'public.agent_skill_draft_files'::regclass)`;

export const agentSkillDraftFilePolicies = () => [
  // The triggers that keep a deleted file's draft and its original run as the
  // table's owner; forced row security would hide every row from them.
  p.pgPolicy("agent_skill_draft_files_owner_access", {
    for: "all",
    to: "public",
    using: agentSkillDraftFileOwnerCheck,
    withCheck: agentSkillDraftFileOwnerCheck,
  }),
  p.pgPolicy("agent_skill_draft_file_select", {
    for: "select",
    to: stella,
    using: agentSkillChildWriteCheck("agent_skill_draft_files"),
  }),
  p.pgPolicy("agent_skill_draft_file_insert", {
    for: "insert",
    to: stella,
    withCheck: agentSkillChildWriteCheck("agent_skill_draft_files"),
  }),
  p.pgPolicy("agent_skill_draft_file_update", {
    for: "update",
    to: stella,
    using: agentSkillChildWriteCheck("agent_skill_draft_files"),
    withCheck: agentSkillChildWriteCheck("agent_skill_draft_files"),
  }),
  p.pgPolicy("agent_skill_draft_file_delete", {
    for: "delete",
    to: stella,
    using: agentSkillChildWriteCheck("agent_skill_draft_files"),
  }),
];

/**
 * Revisions are written only by the `record_agent_skill_revision` trigger
 * (SECURITY DEFINER), so the app role gets a select policy and nothing else:
 * with no insert/update/delete policy, row security refuses those outright.
 */
export const agentSkillRevisionPolicies = () => [
  p.pgPolicy("agent_skill_revision_select", {
    for: "select",
    to: stella,
    // A suggestion anchors to the published body. Only editors may read
    // history, and the revision routes also require edit access for metadata.
    using: sql`(${organizationCheck} AND EXISTS (
      SELECT 1 FROM agent_skills s
      WHERE s.id = agent_skill_revisions.skill_id
        AND s.organization_id = agent_skill_revisions.organization_id
        AND (
          ${agentSkillWriteRule("s", "edit")}
          OR (s.publication = 'published' AND s.body = agent_skill_revisions.body AND ${agentSkillViewRule("s")})
        )
    ))`,
  }),
];

export const agentSkillChildPolicies = (
  tableName: string,
  policyPrefix: string,
) => {
  // Check the parent once. Editors can review any suggestion. A reader's
  // own suggestion also needs its base to remain visible under revision RLS.
  const visible =
    tableName === "agent_skill_proposals"
      ? sql`(${organizationCheck} AND EXISTS (
        SELECT 1 FROM agent_skills s
        WHERE s.id = agent_skill_proposals.skill_id
          AND s.organization_id = agent_skill_proposals.organization_id
          AND CASE WHEN ${agentSkillWriteRule("s", "edit")} THEN true
            ELSE agent_skill_proposals.author_id = (SELECT current_setting('${sql.raw(SETTING_USER_ID)}', true))
              AND ${agentSkillViewRule("s")}
              AND EXISTS (
                SELECT 1 FROM agent_skill_revisions r
                WHERE r.id = agent_skill_proposals.base_revision_id
                  AND r.skill_id = s.id
                  AND r.organization_id = s.organization_id
              )
          END
      ))`
      : agentSkillChildWriteCheck(tableName);
  return [
    p.pgPolicy(`${policyPrefix}_select`, {
      for: "select",
      to: stella,
      using: visible,
    }),
    p.pgPolicy(`${policyPrefix}_insert`, {
      for: "insert",
      to: stella,
      withCheck: visible,
    }),
    p.pgPolicy(`${policyPrefix}_update`, {
      for: "update",
      to: stella,
      using: visible,
      withCheck: visible,
    }),
    p.pgPolicy(`${policyPrefix}_delete`, {
      for: "delete",
      to: stella,
      using: visible,
    }),
  ];
};

export const chatThreadPolicies = () => [
  p.pgPolicy("chat_thread_select", {
    for: "select",
    to: stella,
    using: chatThreadReadCheck,
  }),
  p.pgPolicy("chat_thread_insert", {
    for: "insert",
    to: stella,
    withCheck: chatThreadScopeCheck,
  }),
  p.pgPolicy("chat_thread_update", {
    for: "update",
    to: stella,
    using: chatThreadUpdateCheck,
  }),
  p.pgPolicy("chat_thread_delete", {
    for: "delete",
    to: stella,
    using: chatThreadScopeCheck,
  }),
];

// Memory rows are visible only within their scope: org-wide (firm),
// the owning user, or a session-accessible workspace (matter). The
// final clause is the ethical wall — a memory derived from matter
// content (`source_data_workspace_ids`) disappears once the actor
// loses access to any contributing matter, even at user scope.
const aiMemoryWorkspaceCheck = sql`workspace_id IN (
  SELECT aw.authorized_workspace_id
  FROM public.${sql.raw(WORKSPACE_ACCESS_VIEW_NAME)} aw
  WHERE aw.workspace_status <> 'deleting'
)`;

const aiMemorySuggestionCheck = sql`(
  status <> 'suggested'
  OR created_by = (SELECT current_setting(
    '${sql.raw(SETTING_USER_ID)}', true
  ))
)`;

const aiMemoryScopeCheck = sql`(
  ${organizationCheck} AND
  ${aiMemorySuggestionCheck} AND
  (
    scope = 'organization'
    OR (scope = 'workspace' AND ${aiMemoryWorkspaceCheck})
    OR (scope = 'user' AND ${userCheck})
  ) AND
  (
    cardinality(source_data_workspace_ids) = 0
    OR ${workspaceArrayCheck(sql`ai_memories.source_data_workspace_ids`)}
  )
)`;

export const aiMemoryPolicies = () => [
  p.pgPolicy("ai_memory_select", {
    for: "select",
    to: stella,
    using: aiMemoryScopeCheck,
  }),
  p.pgPolicy("ai_memory_insert", {
    for: "insert",
    to: stella,
    withCheck: aiMemoryScopeCheck,
  }),
  p.pgPolicy("ai_memory_update", {
    for: "update",
    to: stella,
    using: aiMemoryScopeCheck,
  }),
  p.pgPolicy("ai_memory_delete", {
    for: "delete",
    to: stella,
    using: aiMemoryScopeCheck,
  }),
];

export const chatMessagePolicies = () => [
  p.pgPolicy("chat_message_select", {
    for: "select",
    to: stella,
    using: chatMessageReadCheck,
  }),
  p.pgPolicy("chat_message_insert", {
    for: "insert",
    to: stella,
    withCheck: chatMessageScopeCheck,
  }),
  p.pgPolicy("chat_message_update", {
    for: "update",
    to: stella,
    using: chatMessageUpdateCheck,
  }),
  p.pgPolicy("chat_message_delete", {
    for: "delete",
    to: stella,
    using: chatMessageChangeCheck,
  }),
];

export const chatMessageRevisionPolicies = () => [
  p.pgPolicy("chat_message_revision_select", {
    for: "select",
    to: stella,
    using: chatMessageRevisionScopeCheck,
  }),
  p.pgPolicy("chat_message_revision_insert", {
    for: "insert",
    to: stella,
    withCheck: chatMessageRevisionWriteCheck,
  }),
];

const chatMessageRewriteTableOwnerCheck = sql`current_user = (SELECT pg_catalog.pg_get_userbyid(relowner) FROM pg_catalog.pg_class WHERE oid = 'public.chat_message_rewrites'::regclass)`;

/**
 * What a rewrite in a shared thread replaced or removed: read as the
 * thread's messages are; inserted only by a writer of the thread who names
 * themself as the editor; never changed or deleted by the request role (rows
 * go with their thread).
 */
export const chatMessageRewritePolicies = () => [
  // Row security is forced on this table, so its owner role (cascades,
  // repairs, system reads) needs its own policy.
  p.pgPolicy("chat_message_rewrite_owner", {
    for: "all",
    to: "public",
    using: chatMessageRewriteTableOwnerCheck,
    withCheck: chatMessageRewriteTableOwnerCheck,
  }),
  p.pgPolicy("chat_message_rewrite_select", {
    for: "select",
    to: stella,
    using: chatDerivedThreadReadCheck(sql`chat_message_rewrites.thread_id`),
  }),
  p.pgPolicy("chat_message_rewrite_insert", {
    for: "insert",
    to: stella,
    withCheck: sql`(
  chat_message_rewrites.editor_user_id = (SELECT current_setting(
    '${sql.raw(SETTING_USER_ID)}', true
  ))
  AND ${chatDerivedThreadWriteCheck(sql`chat_message_rewrites.thread_id`)}
)`,
  }),
];

export const chatTurnPolicies = () => [
  p.pgPolicy("chat_turn_select", {
    for: "select",
    to: stella,
    using: chatTurnReadCheck,
  }),
  p.pgPolicy("chat_turn_insert", {
    for: "insert",
    to: stella,
    withCheck: chatTurnScopeCheck,
  }),
  p.pgPolicy("chat_turn_update", {
    for: "update",
    to: stella,
    using: chatTurnChangeCheck,
    withCheck: chatTurnChangeCheck,
  }),
  p.pgPolicy("chat_turn_delete", {
    for: "delete",
    to: stella,
    using: chatTurnChangeCheck,
  }),
];

const queuedMessageScopeCheck = chatQueueScopeCheck("chat_queued_messages", {
  insert: false,
});
const queuedMessageInsertCheck = chatQueueScopeCheck("chat_queued_messages", {
  insert: true,
});

export const chatQueuedMessagePolicies = () => [
  p.pgPolicy("chat_queued_message_select", {
    for: "select",
    to: stella,
    using: queuedMessageScopeCheck,
  }),
  p.pgPolicy("chat_queued_message_insert", {
    for: "insert",
    to: stella,
    withCheck: queuedMessageInsertCheck,
  }),
  p.pgPolicy("chat_queued_message_update", {
    for: "update",
    to: stella,
    using: queuedMessageScopeCheck,
    withCheck: queuedMessageScopeCheck,
  }),
  p.pgPolicy("chat_queued_message_delete", {
    for: "delete",
    to: stella,
    using: queuedMessageScopeCheck,
  }),
];

/** Whoever may write the thread adds what leaves its queue, whoever queued it,
 *  under the thread's organization and matter, and finds it again by id; none
 *  of them changes or deletes it. */
export const chatKeptQueuedMessagePolicies = () => [
  p.pgPolicy("chat_kept_queued_message_select", {
    for: "select",
    to: stella,
    using: chatDerivedThreadWriteCheck(
      sql`chat_kept_queued_messages.thread_id`,
    ),
  }),
  p.pgPolicy("chat_kept_queued_message_insert", {
    for: "insert",
    to: stella,
    withCheck: chatQueueScopeCheck("chat_kept_queued_messages", {
      insert: false,
    }),
  }),
];

const queueHoldScopeCheck = chatQueueScopeCheck("chat_queue_holds", {
  insert: false,
});
const queueHoldInsertCheck = chatQueueScopeCheck("chat_queue_holds", {
  insert: true,
});

export const chatQueueHoldPolicies = () => [
  p.pgPolicy("chat_queue_hold_select", {
    for: "select",
    to: stella,
    using: queueHoldScopeCheck,
  }),
  p.pgPolicy("chat_queue_hold_insert", {
    for: "insert",
    to: stella,
    withCheck: queueHoldInsertCheck,
  }),
  p.pgPolicy("chat_queue_hold_update", {
    for: "update",
    to: stella,
    using: queueHoldScopeCheck,
    withCheck: queueHoldScopeCheck,
  }),
  p.pgPolicy("chat_queue_hold_delete", {
    for: "delete",
    to: stella,
    using: queueHoldScopeCheck,
  }),
];

// A receipt names its thread and is seen only with it: the thread's own
// policy decides the matter and data scope, so the receipt keeps no copy of
// the thread's workspace that could go stale. A receipt is its sender's own,
// in a thread they own or co-work in.
const commandReceiptScopeCheck = sql`(
  ${userCheck} AND ${organizationCheck} AND
  EXISTS (
    SELECT 1 FROM chat_threads ct
    WHERE ct.id = chat_command_receipts.thread_id
      AND ct.organization_id = chat_command_receipts.organization_id
      AND ${chatThreadWriterCheck}
  )
)`;

/**
 * A receipt is written once and never changed; its update policy holds a
 * changed row to the same scope as every other request-role table.
 */
export const chatCommandReceiptPolicies = () => [
  p.pgPolicy("chat_command_receipt_select", {
    for: "select",
    to: stella,
    using: commandReceiptScopeCheck,
  }),
  p.pgPolicy("chat_command_receipt_insert", {
    for: "insert",
    to: stella,
    withCheck: commandReceiptScopeCheck,
  }),
  p.pgPolicy("chat_command_receipt_update", {
    for: "update",
    to: stella,
    using: commandReceiptScopeCheck,
    withCheck: commandReceiptScopeCheck,
  }),
  p.pgPolicy("chat_command_receipt_delete", {
    for: "delete",
    to: stella,
    using: commandReceiptScopeCheck,
  }),
];

const chatSecretScopeCheck = sql`(
  ${userCheck} AND ${organizationCheck} AND
  EXISTS (
    SELECT 1 FROM chat_threads ct
    WHERE ct.id = chat_secrets.thread_id
      AND ct.organization_id = chat_secrets.organization_id
      AND ct.user_id = chat_secrets.user_id
  )
)`;

const chatSecretOwnerCheck = sql`current_user = (SELECT pg_catalog.pg_get_userbyid(relowner) FROM pg_catalog.pg_class WHERE oid = 'public.chat_secrets'::regclass)`;

export const chatSecretPolicies = () => [
  p.pgPolicy("chat_secrets_owner_access", {
    for: "all",
    to: "public",
    using: chatSecretOwnerCheck,
    withCheck: chatSecretOwnerCheck,
  }),
  p.pgPolicy("chat_secret_select", {
    for: "select",
    to: stella,
    using: chatSecretScopeCheck,
  }),
  p.pgPolicy("chat_secret_insert", {
    for: "insert",
    to: stella,
    withCheck: chatSecretScopeCheck,
  }),
  p.pgPolicy("chat_secret_update", {
    for: "update",
    to: stella,
    using: chatSecretScopeCheck,
    withCheck: chatSecretScopeCheck,
  }),
  p.pgPolicy("chat_secret_delete", {
    for: "delete",
    to: stella,
    using: chatSecretScopeCheck,
  }),
];

// A subagent run is its starter's own, in a thread they may write and still
// read under the thread's matter and data scope: another member of a shared
// thread, or the starter after losing the matter, neither sees nor continues it.
const chatSubagentRunScopeCheck = sql`(
  ${userCheck} AND ${organizationCheck} AND
  (workspace_id IS NULL OR ${workspaceCheck}) AND
  ${chatDerivedThreadWriteCheck(sql`chat_subagent_runs.thread_id`)}
)`;

const chatSubagentRunOwnerCheck = sql`current_user = (SELECT pg_catalog.pg_get_userbyid(relowner) FROM pg_catalog.pg_class WHERE oid = 'public.chat_subagent_runs'::regclass)`;

export const chatSubagentRunPolicies = () => [
  // Row security is forced on this table, so its owner role (the retention
  // sweep, cascades) needs its own policy.
  p.pgPolicy("chat_subagent_runs_owner_access", {
    for: "all",
    to: "public",
    using: chatSubagentRunOwnerCheck,
    withCheck: chatSubagentRunOwnerCheck,
  }),
  p.pgPolicy("chat_subagent_run_select", {
    for: "select",
    to: stella,
    using: chatSubagentRunScopeCheck,
  }),
  p.pgPolicy("chat_subagent_run_insert", {
    for: "insert",
    to: stella,
    withCheck: chatSubagentRunScopeCheck,
  }),
  p.pgPolicy("chat_subagent_run_update", {
    for: "update",
    to: stella,
    using: chatSubagentRunScopeCheck,
    withCheck: chatSubagentRunScopeCheck,
  }),
  p.pgPolicy("chat_subagent_run_delete", {
    for: "delete",
    to: stella,
    using: chatSubagentRunScopeCheck,
  }),
];

const chatLocalRunStepContentOwnerCheck = sql`current_user = (SELECT pg_catalog.pg_get_userbyid(relowner) FROM pg_catalog.pg_class WHERE oid = 'public.chat_local_run_step_contents'::regclass)`;

// What a local run's steps produced is thread content: a member reads a step
// only with its thread, under the thread's own scope, so a reader the thread
// is shared with reads it as its owner does. Nothing but the gateway's owner
// connection writes it, settled against the run that sends it, so the
// application role gets no write policy.
export const chatLocalRunStepContentPolicies = () => [
  p.pgPolicy("chat_local_run_step_contents_owner_access", {
    for: "all",
    to: "public",
    using: chatLocalRunStepContentOwnerCheck,
    withCheck: chatLocalRunStepContentOwnerCheck,
  }),
  p.pgPolicy("chat_local_run_step_content_select", {
    for: "select",
    to: stella,
    using: chatDerivedThreadReadCheck(
      sql`chat_local_run_step_contents.thread_id`,
    ),
  }),
];

export const chatThreadSearchDocumentPolicies = () => [
  p.pgPolicy("chat_thread_search_document_select", {
    for: "select",
    to: stella,
    using: chatDerivedThreadScopeCheck(
      sql`chat_thread_search_documents.thread_id`,
    ),
  }),
  p.pgPolicy("chat_thread_search_document_insert", {
    for: "insert",
    to: stella,
    withCheck: chatDerivedThreadScopeCheck(
      sql`chat_thread_search_documents.thread_id`,
    ),
  }),
  p.pgPolicy("chat_thread_search_document_update", {
    for: "update",
    to: stella,
    using: chatDerivedThreadScopeCheck(
      sql`chat_thread_search_documents.thread_id`,
    ),
  }),
  p.pgPolicy("chat_thread_search_document_delete", {
    for: "delete",
    to: stella,
    using: chatDerivedThreadScopeCheck(
      sql`chat_thread_search_documents.thread_id`,
    ),
  }),
];

export const chatThreadPreviewPassagePolicies = () => [
  p.pgPolicy("chat_thread_preview_passage_select", {
    for: "select",
    to: stella,
    using: chatDerivedThreadScopeCheck(
      sql`chat_thread_search_preview_passages.thread_id`,
      chatThreadEmbeddedDataCheck,
    ),
  }),
  p.pgPolicy("chat_thread_preview_passage_no_insert", {
    as: "restrictive",
    for: "insert",
    to: stella,
    withCheck: sql`false`,
  }),
  p.pgPolicy("chat_thread_preview_passage_no_update", {
    as: "restrictive",
    for: "update",
    to: stella,
    using: sql`false`,
  }),
  p.pgPolicy("chat_thread_preview_passage_no_delete", {
    as: "restrictive",
    for: "delete",
    to: stella,
    using: sql`false`,
  }),
];

export const chatMessageSearchDocumentPolicies = () => [
  // Read as the thread's messages are, by its owner and the readers its
  // shares cover; writes stay the owner's.
  p.pgPolicy("chat_message_search_document_select", {
    for: "select",
    to: stella,
    using: chatDerivedThreadReadCheck(
      sql`chat_message_search_documents.thread_id`,
    ),
  }),
  p.pgPolicy("chat_message_search_document_insert", {
    for: "insert",
    to: stella,
    withCheck: chatDerivedThreadScopeCheck(
      sql`chat_message_search_documents.thread_id`,
    ),
  }),
  p.pgPolicy("chat_message_search_document_update", {
    for: "update",
    to: stella,
    using: chatDerivedThreadScopeCheck(
      sql`chat_message_search_documents.thread_id`,
    ),
  }),
  p.pgPolicy("chat_message_search_document_delete", {
    for: "delete",
    to: stella,
    using: chatDerivedThreadScopeCheck(
      sql`chat_message_search_documents.thread_id`,
    ),
  }),
];

export const chatThreadCompactionPolicies = () => [
  p.pgPolicy("chat_thread_compaction_select", {
    for: "select",
    to: stella,
    using: chatDerivedThreadWriteCheck(sql`chat_thread_compactions.thread_id`),
  }),
  p.pgPolicy("chat_thread_compaction_insert", {
    for: "insert",
    to: stella,
    withCheck: chatDerivedThreadWriteCheck(
      sql`chat_thread_compactions.thread_id`,
    ),
  }),
  p.pgPolicy("chat_thread_compaction_update", {
    for: "update",
    to: stella,
    using: chatDerivedThreadWriteCheck(sql`chat_thread_compactions.thread_id`),
  }),
  p.pgPolicy("chat_thread_compaction_delete", {
    for: "delete",
    to: stella,
    using: chatDerivedThreadWriteCheck(sql`chat_thread_compactions.thread_id`),
  }),
];

/**
 * Append-only: a name keeps its meaning for the thread's life, so rows are
 * inserted and read, never changed; they go with their thread (the foreign
 * key cascades).
 */
export const chatThreadNamePolicies = () => [
  p.pgPolicy("chat_thread_name_select", {
    for: "select",
    to: stella,
    using: chatDerivedThreadWriteCheck(sql`chat_thread_names.thread_id`),
  }),
  p.pgPolicy("chat_thread_name_insert", {
    for: "insert",
    to: stella,
    withCheck: chatDerivedThreadWriteCheck(sql`chat_thread_names.thread_id`),
  }),
];

/** A co-worker's send reads and extends the thread's placeholders too; a
 *  reader's never does. */
export const chatThreadPlaceholderPolicies = () => [
  p.pgPolicy("chat_thread_placeholder_select", {
    for: "select",
    to: stella,
    using: chatDerivedThreadWriteCheck(sql`chat_thread_placeholders.thread_id`),
  }),
  p.pgPolicy("chat_thread_placeholder_insert", {
    for: "insert",
    to: stella,
    withCheck: chatDerivedThreadWriteCheck(
      sql`chat_thread_placeholders.thread_id`,
    ),
  }),
];

const ownsChatPlaceholderOrigins = sql`current_user = (SELECT pg_catalog.pg_get_userbyid(relowner) FROM pg_catalog.pg_class WHERE oid = 'public.chat_placeholder_origins'::regclass)`;
const ownsChatWaitingCallInputs = sql`current_user = (SELECT pg_catalog.pg_get_userbyid(relowner) FROM pg_catalog.pg_class WHERE oid = 'public.chat_waiting_call_inputs'::regclass)`;

/** A connected service is one member's own, so only the thread's owner reads
 *  what it returned under a placeholder, or adds to it. The table's owner
 *  sees rows for the functions that clean up as the owner. */
export const chatPlaceholderOriginPolicies = () => [
  p.pgPolicy("chat_placeholder_origin_select", {
    for: "select",
    to: stella,
    using: chatDerivedThreadScopeCheck(sql`chat_placeholder_origins.thread_id`),
  }),
  p.pgPolicy("chat_placeholder_origin_insert", {
    for: "insert",
    to: stella,
    withCheck: chatDerivedThreadScopeCheck(
      sql`chat_placeholder_origins.thread_id`,
    ),
  }),
  p.pgPolicy("chat_placeholder_origin_owner_select", {
    for: "select",
    to: "public",
    using: ownsChatPlaceholderOrigins,
  }),
  p.pgPolicy("chat_placeholder_origin_owner_delete", {
    for: "delete",
    to: "public",
    using: ownsChatPlaceholderOrigins,
  }),
];

/** What a waiting call will send is the thread owner's alone to read, also in
 *  a thread others may read or write. The table's owner sees rows for the
 *  functions that clean up as the owner, and only withdraws or deletes. */
export const chatWaitingCallInputPolicies = () => [
  p.pgPolicy("chat_waiting_call_input_select", {
    for: "select",
    to: stella,
    using: chatDerivedThreadScopeCheck(sql`chat_waiting_call_inputs.thread_id`),
  }),
  p.pgPolicy("chat_waiting_call_input_insert", {
    for: "insert",
    to: stella,
    withCheck: chatDerivedThreadScopeCheck(
      sql`chat_waiting_call_inputs.thread_id`,
    ),
  }),
  p.pgPolicy("chat_waiting_call_input_delete", {
    for: "delete",
    to: stella,
    using: chatDerivedThreadScopeCheck(sql`chat_waiting_call_inputs.thread_id`),
  }),
  p.pgPolicy("chat_waiting_call_input_owner_select", {
    for: "select",
    to: "public",
    using: ownsChatWaitingCallInputs,
  }),
  p.pgPolicy("chat_waiting_call_input_owner_update", {
    for: "update",
    to: "public",
    using: sql`${ownsChatWaitingCallInputs} AND state = 'waiting'`,
    withCheck: sql`${ownsChatWaitingCallInputs} AND state = 'withdrawn'`,
  }),
  p.pgPolicy("chat_waiting_call_input_owner_delete", {
    for: "delete",
    to: "public",
    using: ownsChatWaitingCallInputs,
  }),
];

export const fileChatThreadPolicies = () => [
  p.pgPolicy("file_chat_thread_select", {
    for: "select",
    to: stella,
    using: fileChatThreadScopeCheck,
  }),
  p.pgPolicy("file_chat_thread_insert", {
    for: "insert",
    to: stella,
    withCheck: fileChatThreadScopeCheck,
  }),
  p.pgPolicy("file_chat_thread_update", {
    for: "update",
    to: stella,
    using: fileChatThreadScopeCheck,
  }),
  p.pgPolicy("file_chat_thread_delete", {
    for: "delete",
    to: stella,
    using: fileChatThreadScopeCheck,
  }),
];

export const templateChatThreadPolicies = () => [
  p.pgPolicy("template_chat_thread_select", {
    for: "select",
    to: stella,
    using: templateChatThreadScopeCheck,
  }),
  p.pgPolicy("template_chat_thread_insert", {
    for: "insert",
    to: stella,
    withCheck: templateChatThreadScopeCheck,
  }),
  p.pgPolicy("template_chat_thread_update", {
    for: "update",
    to: stella,
    using: templateChatThreadScopeCheck,
  }),
  p.pgPolicy("template_chat_thread_delete", {
    for: "delete",
    to: stella,
    using: templateChatThreadScopeCheck,
  }),
];

type InvoicePolicyColumns = {
  id: p.AnyPgColumn;
  organizationId: p.AnyPgColumn;
  workspaceId: p.AnyPgColumn;
  clientId: p.AnyPgColumn;
  originalInvoiceId: p.AnyPgColumn;
};

/** The owner-evaluated predicate sees hidden lines, preventing partial invoices. */
export const invoicePolicies = (table: InvoicePolicyColumns) => {
  const access = sql`public.stella_invoice_access(${table.id}, ${table.organizationId}, ${table.workspaceId}, ${table.clientId}, ${table.originalInvoiceId})`;
  return [
    p.pgPolicy("invoices_workspace_select", {
      for: "select",
      to: stella,
      using: access,
    }),
    p.pgPolicy("invoices_workspace_insert", {
      for: "insert",
      to: stella,
      withCheck: access,
    }),
    p.pgPolicy("invoices_workspace_update", {
      for: "update",
      to: stella,
      using: access,
      withCheck: access,
    }),
    p.pgPolicy("invoices_workspace_delete", {
      for: "delete",
      to: stella,
      using: access,
    }),
  ];
};

/**
 * A row that belongs to one invoice (a line, a payment) is visible and
 * writable only while its invoice is: the invoice's own policy decides
 * whole-invoice access, so a caller never sees part of an invoice it cannot open.
 */
export const completeInvoiceVisibilityPolicy = (
  tableName:
    | "invoice_advance_deductions"
    | "invoice_lines"
    | "invoice_payments"
    | "invoice_sends",
  table: { invoiceId: p.AnyPgColumn },
) =>
  p.pgPolicy(`${tableName}_complete_invoice`, {
    as: "restrictive",
    for: "all",
    to: stella,
    using: sql`EXISTS (SELECT 1 FROM public.invoices i WHERE i.id = ${table.invoiceId})`,
    withCheck: sql`EXISTS (SELECT 1 FROM public.invoices i WHERE i.id = ${table.invoiceId})`,
  });

const INVOICE_PAYMENTS_OWNER = sql`current_user = (SELECT pg_catalog.pg_get_userbyid(relowner) FROM pg_catalog.pg_class WHERE oid = 'public.invoice_payments'::regclass)`;

/**
 * FORCE RLS applies to the table owner, which runs the online backfill that
 * records the settlement of invoices marked paid before payment records
 * existed. It reads every payment (so a repaired invoice leaves its selection)
 * and inserts only legacy-origin, recorder-less settlements; it never updates or deletes.
 */
export const invoicePaymentOwnerBackfillPolicies = (
  table: { origin: p.AnyPgColumn; recordedBy: p.AnyPgColumn },
  legacyOrigin: SQL,
) => [
  p.pgPolicy("invoice_payments_owner_select", {
    for: "select",
    to: "public",
    using: INVOICE_PAYMENTS_OWNER,
  }),
  p.pgPolicy("invoice_payments_owner_backfill_insert", {
    for: "insert",
    to: "public",
    withCheck: sql`${INVOICE_PAYMENTS_OWNER} AND ${table.origin} = ${legacyOrigin} AND ${table.recordedBy} IS NULL`,
  }),
];

const NUMBER_SERIES_ALLOCATIONS_OWNER = sql`current_user = (SELECT pg_catalog.pg_get_userbyid(relowner) FROM pg_catalog.pg_class WHERE oid = 'public.number_series_allocations'::regclass)`;

/**
 * FORCE RLS applies to the table owner, which runs the online backfill that
 * links each allocated number to the issued invoice holding it. It reads
 * every allocation and only sets the invoice of one that has none; it never
 * inserts, deletes or relinks.
 */
export const numberAllocationOwnerBackfillPolicies = (table: {
  invoiceId: p.AnyPgColumn;
}) => [
  p.pgPolicy("number_series_allocations_owner_select", {
    for: "select",
    to: "public",
    using: NUMBER_SERIES_ALLOCATIONS_OWNER,
  }),
  p.pgPolicy("number_series_allocations_owner_backfill_update", {
    for: "update",
    to: "public",
    using: sql`${NUMBER_SERIES_ALLOCATIONS_OWNER} AND ${table.invoiceId} IS NULL`,
    withCheck: sql`${NUMBER_SERIES_ALLOCATIONS_OWNER} AND ${table.invoiceId} IS NOT NULL`,
  }),
];

/**
 * Payments are reversed by voiding, never removed: the request role cannot
 * delete one. The organization's own deletion still cascades.
 */
export const invoicePaymentNoDeletePolicy = () =>
  p.pgPolicy("invoice_payments_no_delete", {
    as: "restrictive",
    for: "delete",
    to: stella,
    using: sql`false`,
  });

// FORCE RLS applies to the table owner, which runs the SECURITY DEFINER
// invoice access, guard, and reserved-charge functions. They must see every
// line to decide whole-invoice visibility; owner writes remain denied.
export const invoiceLineOwnerReadPolicy = () =>
  p.pgPolicy("invoice_lines_owner_select", {
    for: "select",
    to: "public",
    using: sql`current_user = (SELECT pg_catalog.pg_get_userbyid(relowner) FROM pg_catalog.pg_class WHERE oid = 'public.invoice_lines'::regclass)`,
  });

// A client's invoice link prints the seller through a SECURITY DEFINER function,
// which runs as the table owner under FORCE RLS. Only the owner gains SELECT.
export const sellerProfileOwnerReadPolicy = () =>
  p.pgPolicy("seller_profiles_owner_select", {
    for: "select",
    to: "public",
    using: sql`current_user = (SELECT pg_catalog.pg_get_userbyid(relowner) FROM pg_catalog.pg_class WHERE oid = 'public.seller_profiles'::regclass)`,
  });

const SETTLEMENT_ACCOUNTS_OWNER = sql`current_user = (SELECT pg_catalog.pg_get_userbyid(relowner) FROM pg_catalog.pg_class WHERE oid = 'public.settlement_accounts'::regclass)`;

// Online backfill from seller_profiles runs as the table owner under FORCE RLS.
export const settlementAccountOwnerBackfillPolicies = () => [
  p.pgPolicy("settlement_accounts_owner_select", {
    for: "select",
    to: "public",
    using: SETTLEMENT_ACCOUNTS_OWNER,
  }),
  p.pgPolicy("settlement_accounts_owner_backfill_insert", {
    for: "insert",
    to: "public",
    withCheck: SETTLEMENT_ACCOUNTS_OWNER,
  }),
];

// The deduction guard counts every deduction of an advance, and an invoice link
// prints them; both run as the table owner. Only the owner gains SELECT.
export const invoiceAdvanceDeductionOwnerReadPolicy = () =>
  p.pgPolicy("invoice_advance_deductions_owner_select", {
    for: "select",
    to: "public",
    using: sql`current_user = (SELECT pg_catalog.pg_get_userbyid(relowner) FROM pg_catalog.pg_class WHERE oid = 'public.invoice_advance_deductions'::regclass)`,
  });

// The timer presence function reads every member's timer under FORCE RLS.
// Only the table owner gains SELECT; request-role visibility and owner writes stay unchanged.
export const timeTimerOwnerReadPolicy = () =>
  p.pgPolicy("time_timers_owner_select", {
    for: "select",
    to: "public",
    using: sql`current_user = (SELECT pg_catalog.pg_get_userbyid(relowner) FROM pg_catalog.pg_class WHERE oid = 'public.time_timers'::regclass)`,
  });
