/** The suite's test database client. */
type TestDatabaseClient = {
  exec: (statement: string) => Promise<unknown>;
};

const GUARD = "corpus_index_projection_intents_update_guard";

/**
 * Runs `write` with the intent lifecycle guard off, and turns it on again
 * whatever `write` does. Every other write a suite makes stays under the
 * guard. Reach it only through the two names below, which say why a
 * fixture may step outside the lifecycle.
 */
const withLifecycleGuardOff = async <T>(
  client: TestDatabaseClient,
  write: () => Promise<T>,
): Promise<T> => {
  await client.exec(
    `ALTER TABLE corpus_index_projection_intents DISABLE TRIGGER ${GUARD}`,
  );
  try {
    return await write();
  } finally {
    await client.exec(
      `ALTER TABLE corpus_index_projection_intents ENABLE TRIGGER ${GUARD}`,
    );
  }
};

/**
 * Shifts recorded instants of projection intents, as if the clock had moved:
 * a barrier comes due, an acceptance ages or is still to come. No writer may
 * change a recorded start, commit or barrier, and the guard refuses it. Use
 * it only to shift instants, never to change a status or a lease.
 */
export const travelCorpusProjectionClock = withLifecycleGuardOff;

/**
 * Seeds intents straight into a status the lifecycle reaches, for a suite
 * about what reads or repairs such rows rather than how they got there. A
 * suite about the lifecycle walks it instead.
 */
export const seedCorpusProjectionIntentHistory = withLifecycleGuardOff;
