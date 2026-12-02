import { Result } from "better-result";
import * as v from "valibot";

import { validateContactImportCandidates } from "@/api/handlers/contacts/contact-import-file";
import {
  contactImportCandidateSchema,
  taxIdSchemeSchema,
} from "@/api/handlers/contacts/contact-import-schema";
import { ACCOUNT_ACCESS, createSafeRootHandler } from "@/api/lib/api-handlers";
import type { HandlerConfig } from "@/api/lib/api-handlers";
import { LIMITS } from "@/api/lib/limits";

const importValidateBodySchema = v.pipe(
  v.object({
    taxIdScheme: taxIdSchemeSchema,
    rows: v.pipe(
      v.array(contactImportCandidateSchema),
      v.maxLength(LIMITS.contactsImportRowsMax),
    ),
    rowNumbers: v.pipe(
      v.array(v.pipe(v.number(), v.integer(), v.minValue(1))),
      v.maxLength(LIMITS.contactsImportRowsMax),
    ),
  }),
  v.check(
    ({ rowNumbers, rows }) => rowNumbers.length === rows.length,
    "Every import row needs a source row number",
  ),
);

const config = {
  effect: "unverified",
  contract: "patch",
  description:
    "Check a reviewed batch of contacts against the import rules without " +
    "persisting anything: the same per-row issues a file preview reports, " +
    "over rows that may have been extracted, edited, or assembled by hand. " +
    "Under taxIdScheme br_cpf_cnpj a passing row comes back with its tax id " +
    "normalized to bare digits.",
  permissions: { contact: ["create"] },
  accountAccess: ACCOUNT_ACCESS.sandbox,
  mcp: { type: "internal", reason: "upload_mechanics" },
  body: importValidateBodySchema,
} satisfies HandlerConfig;

const validateContactImport = createSafeRootHandler(
  config,
  // oxlint-disable-next-line require-yield, typescript/require-await -- safe handlers must remain async generators for Result.gen error capture.
  async function* ({ body: { rowNumbers, rows, taxIdScheme } }) {
    const validated = validateContactImportCandidates({
      candidates: rows,
      rowNumbers,
      taxIdScheme,
    });

    return Result.ok({
      errorCount: validated.reduce(
        (total, { issues }) => total + issues.length,
        0,
      ),
      rows: validated,
      validCount: validated.filter(({ issues }) => issues.length === 0).length,
    });
  },
);

export default validateContactImport;
