import type { ReservedSQL } from "bun";

/** Owns the session lock for cluster-wide local test provisioning. */
export const withSharedPostgresLock = async <T>(
  connection: ReservedSQL,
  work: () => Promise<T>,
) => {
  await connection`SELECT pg_advisory_lock(5711, 15432)`;
  try {
    return await work();
  } finally {
    await connection`SELECT pg_advisory_unlock(5711, 15432)`;
  }
};

// Session locks live in postgres. Hash collisions only postpone collection.
export const holdWorkerParent = async (
  session: ReservedSQL,
  parent: string,
) => {
  const [lock] =
    await session`SELECT pg_try_advisory_lock_shared(5712, hashtext(${parent})) AS held`;
  return lock?.held === true;
};

export const withIdleWorkerParent = async (
  session: ReservedSQL,
  parent: string,
  work: () => Promise<void>,
) => {
  const [lock] =
    await session`SELECT pg_try_advisory_lock(5712, hashtext(${parent})) AS held`;
  if (lock?.held !== true) {
    return;
  }
  try {
    await work();
  } finally {
    await session`SELECT pg_advisory_unlock(5712, hashtext(${parent}))`;
  }
};
