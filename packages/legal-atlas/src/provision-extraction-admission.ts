import { CASE_LAW_JURISDICTIONS } from "@stll/api-contract/case-law-jurisdictions";
import { LANGUAGES } from "@stll/locales";

/** Every known decision country/language runs EU extraction, including multilingual text. */
export const PROVISION_EXTRACTION_ADMISSION_SCOPES =
  CASE_LAW_JURISDICTIONS.flatMap((jurisdiction) =>
    LANGUAGES.map(({ code }) => ({ jurisdiction, language: code })),
  );

/**
 * Bumped with every change to `PROVISION_EXTRACTION_ADMISSION_SCOPES`. The database
 * stores the highest revision a deployment has applied, and a binary built
 * with a lower one leaves scopes alone, so a replica still running the
 * previous release cannot undo a newer admission during a rolling deploy.
 * The admission test pins each revision to the scopes it admits.
 */
export const PROVISION_EXTRACTION_ADMISSION_REVISION = 2;
