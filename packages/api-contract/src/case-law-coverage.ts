/** Sync health and the date of the stored count are independent. */
export const lateStoredCount = ({
  health,
  storedAsOf,
}: {
  health: { storedCount?: "stale" | undefined };
  storedAsOf?: string | null | undefined;
}) => (health.storedCount === "stale" ? { asOf: storedAsOf ?? null } : null);
