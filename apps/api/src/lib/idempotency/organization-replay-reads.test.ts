import { expect, test } from "bun:test";

import { ORGANIZATION_ROLE_NAMES } from "@stll/auth-model";
import { roleAllows } from "@stll/permissions/role-grants";

import listClauseCategories from "@/api/handlers/clauses/categories/list";
import getClause from "@/api/handlers/clauses/get";
import listClauseVariants from "@/api/handlers/clauses/variants/list";
import getContact from "@/api/handlers/contacts/get";
import listDocumentTypes from "@/api/handlers/document-types/list";
import getLibraryEdition from "@/api/handlers/library/editions/get";
import getLibrarySection from "@/api/handlers/library/editions/sections/get";
import listTemplateCategories from "@/api/handlers/templates/categories/list";
import getTemplate from "@/api/handlers/templates/get";
import type { AcceptedId } from "@/api/lib/idempotency/organization-replay-authorization.type-test";

/** The route that reads each kind of record the organization check accepts. */
const readRoutes = {
  clause: getClause,
  clauseCategory: listClauseCategories,
  clauseVariant: listClauseVariants,
  contact: getContact,
  documentType: listDocumentTypes,
  libraryEdition: getLibraryEdition,
  librarySection: getLibrarySection,
  template: getTemplate,
  templateCategory: listTemplateCategories,
} as const satisfies Record<AcceptedId, unknown>;

test.each(Object.entries(readRoutes))(
  "every role may read a %s",
  (_, { config }) => {
    expect(
      ORGANIZATION_ROLE_NAMES.filter(
        (role) => !roleAllows(role, config.permissions),
      ),
    ).toEqual([]);
  },
);
