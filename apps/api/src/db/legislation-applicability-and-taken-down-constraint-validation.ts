import { readConstraintCompletion } from "./online-constraint-completion";
import { validateOnlineConstraints } from "./online-ddl";
import type { OnlineConstraintValidation } from "./online-ddl";
import type { OnlineRepair } from "./online-migration-connection";

const INTRODUCED_BY = "20270101123500_legislation_applicability_and_taken_down";

/**
 * Checks added NOT VALID by 20270101123500_legislation_applicability_and_taken_down:
 * the bounded shape checks on the derived dates and the widened pairing check
 * admitting `taken-down` under `withdrawn`.
 */
const LEGISLATION_APPLICABILITY_AND_TAKEN_DOWN_VALIDATIONS = [
  {
    tableName: "legislation_documents",
    constraintName: "legislation_documents_applicability_dates_shape",
    repairName: "legislation_documents_applicability_dates_shape",
  },
  {
    tableName: "legislation_documents",
    constraintName: "legislation_documents_validity_end_dates_shape",
    repairName: "legislation_documents_validity_end_dates_shape",
  },
  {
    tableName: "legislation_documents",
    constraintName: "legislation_documents_window_disposition_basis_pairing",
    // Distinct from 20261224122012's repair name: a database that settled that
    // repair would otherwise read the re-added check as finished work undone.
    repairName:
      "legislation_documents_window_disposition_basis_pairing_taken_down",
  },
] as const;

export const LEGISLATION_APPLICABILITY_AND_TAKEN_DOWN_CONSTRAINTS: readonly OnlineConstraintValidation[] =
  LEGISLATION_APPLICABILITY_AND_TAKEN_DOWN_VALIDATIONS.map(
    ({ tableName, constraintName }) => ({ tableName, constraintName }),
  );

export const LEGISLATION_APPLICABILITY_AND_TAKEN_DOWN_CONSTRAINT_VALIDATIONS =
  LEGISLATION_APPLICABILITY_AND_TAKEN_DOWN_VALIDATIONS.map(
    ({ tableName, constraintName, repairName }) =>
      ({
        introducedBy: INTRODUCED_BY,
        name: repairName,
        needsIndexes: [],
        readCompletion: async (connection) =>
          await readConstraintCompletion({
            connection,
            tableName,
            constraintName,
            repairName,
          }),
        repair: async (connection, tables) =>
          await validateOnlineConstraints({
            connection,
            tables,
            constraints: [{ tableName, constraintName }],
          }),
      }) satisfies OnlineRepair,
  );
