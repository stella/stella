import { interceptClient } from "@/api/tests/helpers/intercept-client";
import type { TestDatabase } from "@/api/tests/security/test-utils";

type ActBeforeStatementOptions = {
  /** The first statement this holds for is preceded by `act`. */
  matches: (statement: string) => boolean;
  /**
   * What happens at that moment. Writes through `database` land on the
   * transaction's own connection, and are undone if it rolls back; a
   * rejection fails the statement, and the transaction unless the code under
   * test catches it; a pending promise holds the transaction open, and with it
   * PGlite's only connection.
   */
  act: (database: TestDatabase) => Promise<unknown>;
};

/**
 * `database`, with `act` run once just before the first statement `matches`
 * names. PGlite holds one connection, so another session's commit cannot land
 * between two statements of a transaction; a write made there is what READ
 * COMMITTED shows the next statement of one that did.
 *
 * Assert `acted()`: a moment the code never reached proves nothing.
 */
export const actBeforeStatement = (
  database: TestDatabase,
  { act, matches }: ActBeforeStatementOptions,
) => {
  let acted = false;
  return {
    acted: () => acted,
    database: interceptClient(database, {
      beforeStatement: async (statement, connection) => {
        if (!acted && matches(statement)) {
          acted = true;
          await act(connection());
        }
      },
    }),
  };
};
