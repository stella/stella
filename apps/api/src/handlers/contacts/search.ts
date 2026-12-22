import { Result } from "better-result";
import { eq, ilike, or, sql } from "drizzle-orm";
import * as v from "valibot";

import { arabicNormalize } from "@stll/text-normalize";

import { allOf } from "@/api/db/predicates";
import { contacts } from "@/api/db/schema";
import { contactTypeSchema } from "@/api/handlers/contacts/schema";
import { ACCOUNT_ACCESS, createSafeRootHandler } from "@/api/lib/api-handlers";
import { searchQueryParamSchema } from "@/api/lib/custom-schema";
import { escapeLike } from "@/api/lib/escape-like";

const SEARCH_LIMIT = 20;

const searchContactsQuerySchema = v.object({
  q: v.pipe(searchQueryParamSchema, v.minLength(1)),
  type: v.optional(contactTypeSchema),
});

const searchContacts = createSafeRootHandler(
  {
    effect: "unverified",
    contract: "patch",
    description:
      "Look up contacts by name, for a picker: q matches a substring of the " +
      "display name, first name, last name, or organization name, normalized " +
      "so Arabic spellings match, optionally narrowed by type. Returns at " +
      "most 20 contacts ordered by display name with no cursor; use " +
      "contacts.list to page the whole address book.",
    permissions: { workspace: ["read"] },
    accountAccess: ACCOUNT_ACCESS.sandbox,
    mcp: {
      type: "capability",
      readClass: "tenant",
      reason: "contact_directory",
      consumesServices: false,
    },
    access: "read",
    query: searchContactsQuerySchema,
  },
  async function* ({ safeDb, session, query }) {
    const normalized = arabicNormalize(query.q);
    if (normalized.length === 0) {
      return Result.ok({ items: [] });
    }
    const pattern = `%${escapeLike(normalized)}%`;

    // sql-perf-allow: index contacts_display_name_arabic_norm_trgm_idx, contacts_first_name_arabic_norm_trgm_idx, contacts_last_name_arabic_norm_trgm_idx, contacts_organization_name_arabic_norm_trgm_idx
    const conditions = [
      eq(contacts.organizationId, session.activeOrganizationId),
      or(
        ilike(sql`arabic_normalize(${contacts.displayName})`, pattern),
        ilike(sql`arabic_normalize(${contacts.firstName})`, pattern),
        ilike(sql`arabic_normalize(${contacts.lastName})`, pattern),
        ilike(sql`arabic_normalize(${contacts.organizationName})`, pattern),
      ),
    ];

    if (query.type) {
      conditions.push(eq(contacts.type, query.type));
    }

    const items = yield* Result.await(
      safeDb((tx) =>
        tx
          .select({
            id: contacts.id,
            type: contacts.type,
            displayName: contacts.displayName,
            firstName: contacts.firstName,
            lastName: contacts.lastName,
            organizationName: contacts.organizationName,
            emails: contacts.emails,
            color: contacts.color,
          })
          .from(contacts)
          .where(allOf(conditions))
          .orderBy(contacts.displayName)
          .limit(SEARCH_LIMIT),
      ),
    );

    return Result.ok({ items });
  },
);

export default searchContacts;
