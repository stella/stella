import { Result } from "better-result";
import { and, count, eq, gt, ilike, or } from "drizzle-orm";

import type { ContactType } from "@stll/api-contract";
import { sha256Base64Url } from "@stll/sha256/bun";

import { allOf } from "@/api/db/predicates";
import type { Transaction } from "@/api/db/root";
import type { SafeDb, SafeDbError } from "@/api/db/safe-db-types";
import { contacts, workspaces } from "@/api/db/schema";
import type { SafeId } from "@/api/lib/branded-types";
import { HandlerError } from "@/api/lib/errors/tagged-errors";
import { escapeLike } from "@/api/lib/escape-like";
import { LIMITS } from "@/api/lib/limits";
import {
  createCursorPage,
  decodePaginationCursor,
  encodePaginationCursor,
  isUuidPaginationCursorPart,
  type Page,
} from "@/api/lib/pagination";
import type {
  UnbackedProjectionKeys,
  UnprojectedColumns,
} from "@/api/lib/projection-totality";
import { normalizeTenantPageLimit } from "@/api/lib/rate-limit/action-size-limits";
import { brandPersistedContactId } from "@/api/lib/safe-id-boundaries";

type ContactRow = typeof contacts.$inferSelect;

// Columns intentionally not sent by this page. The address book is a
// directory summary, not the full contact record — `contacts.get` returns
// the rest. A new schema column must either be added to the `.select()`
// below or added here with a reason, or the totality check further down
// fails to typecheck.
const UNPROJECTED_CONTACT_LIST_COLUMNS = [
  // Tenant scope, implied by the caller's active organization.
  "organizationId",
  // Import provenance belongs to contacts.get.
  "externalSource",
  "externalId",
  "externalChangeKey",
  "importedAt",
  // Person-only fields the directory summary omits; full detail is on
  // contacts.get.
  "prefix",
  "middleName",
  "suffix",
  "dateOfBirthYear",
  "dateOfBirthMonth",
  "dateOfBirthDay",
  "nationalityCodes",
  // Monitoring state belongs to the screening surface.
  "sanctionsMonitoringMode",
  // Free-text notes are a detail-view field, not a directory summary field.
  "notes",
  "addresses",
  "metadata",
  // Billing fields belong to the invoicing surface, not the address-book
  // summary; contacts.get returns them.
  "registrationNumber",
  "taxId",
  "vatId",
  "vatPayer",
  "bankAccounts",
  "billingAddress",
  "defaultHourlyRate",
  "currency",
  "paymentTermDays",
  "invoiceLanguage",
  "timeBillingFormat",
  // Attorney assignment surfaces on the matter (workspace) contact fields,
  // not the standalone directory row.
  "originatingAttorneyId",
  "responsibleAttorneyId",
  // Authorship/edit metadata is a detail-view field.
  "createdBy",
  "updatedAt",
] as const satisfies readonly (keyof ContactRow)[];

type ListContactsQuery = {
  cursor?: string;
  limit?: number;
  q?: string;
  type?: ContactType;
};

/**
 * A page boundary is the last listed contact's id and a digest of its display
 * name. The list is ordered by display name, which can be 512 characters
 * long, so the cursor does not carry the name: the read takes it from the row
 * itself, and the digest proves the row still sorts where the page ended. A
 * cursor stays a few dozen characters however long the names are.
 */
const NAME_DIGEST_CHARS = 22;

const nameDigest = (displayName: string): string =>
  sha256Base64Url(displayName).slice(0, NAME_DIGEST_CHARS);

const NAME_DIGEST_PATTERN = new RegExp(
  `^[A-Za-z0-9_-]{${NAME_DIGEST_CHARS}}$`,
  "u",
);

const decodeCursor = (
  cursor: string,
): { id: SafeId<"contact">; nameDigest: string } | null => {
  const parts = decodePaginationCursor(cursor);
  const [id, digest] = parts?.length === 2 ? parts : [];
  return isUuidPaginationCursorPart(id) &&
    typeof digest === "string" &&
    NAME_DIGEST_PATTERN.test(digest)
    ? { id: brandPersistedContactId(id), nameDigest: digest }
    : null;
};

const encodeCursor = (item: { id: string; displayName: string }): string =>
  encodePaginationCursor([item.id, nameDigest(item.displayName)]);

/**
 * The cursor marks no place in the list: its boundary contact was deleted or
 * renamed, or it was not issued by this listing.
 */
const CONTACT_CURSOR_BOUNDARY_GONE =
  "This cursor no longer marks a place in the contact list. Load the list again from the first page.";

// The exact `.select({...})` passed to the query below. Hoisted so the
// selection and the derived `ContactListItem` type can never drift apart:
// a column added to one without the other is either a totality-guard
// failure (added to the select, not the row type -- impossible, since the
// row type is derived from the select) or simply doesn't compile.
const CONTACT_LIST_SELECTION = {
  id: contacts.id,
  type: contacts.type,
  displayName: contacts.displayName,
  firstName: contacts.firstName,
  lastName: contacts.lastName,
  organizationName: contacts.organizationName,
  emails: contacts.emails,
  phones: contacts.phones,
  tags: contacts.tags,
  color: contacts.color,
  createdAt: contacts.createdAt,
  clientMatterCount: count(workspaces.id),
} as const;

// Select + from + join only: the row shape this produces is unaffected by
// the `.where()`/`.groupBy()`/`.orderBy()`/`.limit()` the real query below
// chains onto it, so this alone is enough to derive `ContactListItem` from.
const selectContactListRows = ({
  tx,
  organizationId,
}: {
  tx: Transaction;
  organizationId: SafeId<"organization">;
}) =>
  tx
    .select(CONTACT_LIST_SELECTION)
    .from(contacts)
    .leftJoin(
      workspaces,
      and(
        eq(workspaces.clientId, contacts.id),
        eq(workspaces.organizationId, organizationId),
      ),
    );

// The join-derived aggregate (`clientMatterCount`) traces back to no single
// column, so it stays excluded from the reverse totality check via `Omit`.
type ContactListItem = Awaited<
  ReturnType<typeof selectContactListRows>
>[number];

// Totality guard, bidirectional: every schema column must be projected onto
// the response or explicitly excused above, and the projection cannot carry
// a field that traces back to no real column, aside from the join-derived
// `clientMatterCount`.
type MissingProjectedContactListColumn = UnprojectedColumns<
  ContactRow,
  ContactListItem,
  (typeof UNPROJECTED_CONTACT_LIST_COLUMNS)[number]
>;
type UnexpectedProjectedContactListColumn = UnbackedProjectionKeys<
  ContactRow,
  Omit<ContactListItem, "clientMatterCount">,
  (typeof UNPROJECTED_CONTACT_LIST_COLUMNS)[number]
>;

true satisfies MissingProjectedContactListColumn extends never ? true : never;
true satisfies UnexpectedProjectedContactListColumn extends never
  ? true
  : never;

/** One tenant-scoped contact-directory query shared by HTTP and MCP. */
export const listContactsPage = async ({
  safeDb,
  organizationId,
  query,
}: {
  safeDb: SafeDb;
  organizationId: SafeId<"organization">;
  query: ListContactsQuery;
}): Promise<Result<Page<ContactListItem>, HandlerError<409> | SafeDbError>> => {
  const result = await safeDb(async (tx) => {
    const limit = normalizeTenantPageLimit(
      Math.min(
        query.limit ?? LIMITS.contactsPageSizeDefault,
        LIMITS.contactsPageSizeMax,
      ),
    );
    const conditions = [eq(contacts.organizationId, organizationId)];

    if (query.type) {
      conditions.push(eq(contacts.type, query.type));
    }
    if (query.q) {
      // sql-perf-allow: bounded by one organization's contacts via contacts_org_display_name_idx (and contacts_org_type_idx when type is set)
      conditions.push(ilike(contacts.displayName, `%${escapeLike(query.q)}%`));
    }
    if (query.cursor) {
      const decoded = decodeCursor(query.cursor);
      if (decoded === null) {
        return { type: "boundary-gone" } as const;
      }
      const boundaryId = decoded.id;
      const [boundary] = await tx
        .select({ displayName: contacts.displayName })
        .from(contacts)
        .where(
          and(
            eq(contacts.organizationId, organizationId),
            eq(contacts.id, boundaryId),
          ),
        )
        .limit(1);
      if (
        boundary === undefined ||
        nameDigest(boundary.displayName) !== decoded.nameDigest
      ) {
        return { type: "boundary-gone" } as const;
      }
      const cursorCondition = or(
        gt(contacts.displayName, boundary.displayName),
        and(
          eq(contacts.displayName, boundary.displayName),
          gt(contacts.id, boundaryId),
        ),
      );
      if (cursorCondition) {
        conditions.push(cursorCondition);
      }
    }

    const rows = await selectContactListRows({ tx, organizationId })
      .where(allOf(conditions))
      .groupBy(contacts.id)
      .orderBy(contacts.displayName, contacts.id)
      .limit(limit + 1);

    return {
      type: "page",
      page: createCursorPage({
        rows,
        limit,
        cursorForItem: encodeCursor,
      }),
    } as const;
  });
  if (Result.isError(result)) {
    return Result.err(result.error);
  }
  return result.value.type === "page"
    ? Result.ok(result.value.page)
    : Result.err(
        new HandlerError({
          status: 409,
          code: "invalid_cursor",
          message: CONTACT_CURSOR_BOUNDARY_GONE,
          hint: "Repeat the first call without `cursor`, then pass back the `nextCursor` it returns.",
        }),
      );
};
