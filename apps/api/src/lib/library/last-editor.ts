/**
 * Who last changed an item of the organization's library (templates, agent
 * skills, style sets, playbooks, clauses), written and read in one place.
 *
 * A person's change writes `updated_by` together with `updated_at` through
 * `libraryEdit`, so the time a list shows and the person beside it describe
 * the same change. The `require-library-last-editor` lint rule refuses a
 * write to one of these tables that does not name its editor, unless a
 * `// last-editor: none - <reason>` line above it says why no person changed
 * the item (a counter, a derived column, storage cleanup); such a write
 * leaves `updated_at` alone except for skills. Their database trigger
 * advances the write base on every update, so editors supply only `updatedBy`.
 *
 * A list reads the editor through the organization's membership, so a person
 * who has left the organization, or whose account was deleted, shows as no
 * one rather than leaking a profile across organizations.
 */

import { and, eq, sql } from "drizzle-orm";
import type { SQL } from "drizzle-orm";
import type { AnyPgColumn, PgTable } from "drizzle-orm/pg-core";
import { alias } from "drizzle-orm/pg-core";

import { member, user } from "@/api/db/auth-schema";
import type {
  agentSkills,
  clauses,
  playbookDefinitions,
  styleSets,
  templates,
} from "@/api/db/schema";
import type { SafeId } from "@/api/lib/branded-types";

/** A member of the organization as a list shows them. */
export type MemberSummary = { id: string; name: string; image: string | null };

/** The columns one person's change to a library item writes. */
export type LibraryEdit = { updatedAt: Date; updatedBy: SafeId<"user"> };

/**
 * The change stamp for a library item `editor` changed: spread it into the
 * `.set()` of the write. `at` keeps a time the write already uses elsewhere
 * (an approval time, a version time).
 */
export const libraryEdit = (
  editor: SafeId<"user">,
  at: Date = new Date(),
): LibraryEdit => ({ updatedAt: at, updatedBy: editor });

/** A table whose items record their last editor. */
type LibraryTable =
  | typeof agentSkills
  | typeof clauses
  | typeof playbookDefinitions
  | typeof styleSets
  | typeof templates;

/**
 * `T` when it is statically no library table: a library table, or a type
 * wide enough to hold one (`PgTable`), makes it `never`.
 */
export type NonLibraryTable<T extends PgTable> = T &
  ([Extract<LibraryTable, T>] extends [never]
    ? T extends LibraryTable
      ? never
      : unknown
    : never);

/**
 * A table raw SQL names through an interpolation, typed so that it is no
 * library table: the `require-library-last-editor` rule reads a write through
 * it as one to another table, where it cannot trace a table parameter.
 */
export const nonLibraryTableSql = <T extends PgTable>(
  table: NonLibraryTable<T>,
): SQL => sql`${table}`;

const editorMember = alias(member, "library_editor_member");

/**
 * The editor's user row, declared with the membership scope that alone joins
 * it: a list reaches a profile only through a member of its organization.
 */
const editor = {
  user: alias(user, "library_editor_user"),
  membership: (
    updatedBy: AnyPgColumn,
    organizationId: SafeId<"organization">,
  ) =>
    and(
      eq(editorMember.userId, updatedBy),
      eq(editorMember.organizationId, organizationId),
    ),
};

/** The joined editor columns a list selects, mapped by `toLibraryEditor`. */
export const LIBRARY_EDITOR_COLUMNS = {
  updatedById: editor.user.id,
  updatedByName: editor.user.name,
  updatedByImage: editor.user.image,
} as const;
export type LibraryEditorColumn = keyof typeof LIBRARY_EDITOR_COLUMNS;

/**
 * The two left joins that resolve `updatedBy` to a member of
 * `organizationId`: `query.leftJoin(...member).leftJoin(...user)`.
 */
export const libraryEditorJoins = (
  updatedBy: AnyPgColumn,
  organizationId: SafeId<"organization">,
) =>
  ({
    member: [editorMember, editor.membership(updatedBy, organizationId)],
    user: [editor.user, eq(editor.user.id, editorMember.userId)],
  }) as const;

type LibraryEditorRow = {
  updatedById: string | null;
  updatedByName: string | null;
  updatedByImage: string | null;
};

/**
 * Projection decision for MCP (and the chat tools that run MCP handlers): the
 * last editor is a library page field and stays out of every MCP tool output
 * for now, so a member profile does not reach external clients or a model
 * without a use there. An MCP tool that forwards a library list item drops the
 * field through this helper, which the tool output projections
 * (`lib/chat/projections.ts`) rely on instead of an undeclared-key strip.
 */
export const withoutLibraryEditor = <
  T extends { updatedBy: MemberSummary | null },
>({
  updatedBy: _updatedBy,
  ...item
}: T): Omit<T, "updatedBy"> => item;

/** The member who last changed the item, or null when none is known here. */
export const toLibraryEditor = ({
  updatedById,
  updatedByName,
  updatedByImage,
}: LibraryEditorRow): MemberSummary | null =>
  updatedById === null || updatedByName === null
    ? null
    : { id: updatedById, name: updatedByName, image: updatedByImage };
