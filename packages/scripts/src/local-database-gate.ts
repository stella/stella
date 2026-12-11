/**
 * The database gate's settings for a database a launcher pins itself: the
 * shared test Postgres, a Postgres test run's, an upgrade rehearsal's and a
 * dev stack's at an infra offset. None is RDS, so there is no EBS balance to
 * read (an inherited RDS identifier would take precedence over the opt-out,
 * so it is cleared), and a deployment's busy windows pace that deployment's
 * traffic, not a development database: its migrate or index build runs at
 * any hour. A launcher applies these over its caller's environment, so a
 * shell or an older `apps/api/.env` never holds its migrations either. A
 * launcher whose database target it does not pin keeps that target's gate.
 */
export const LOCAL_DATABASE_GATE_ENV = {
  DB_LOAD_GATE_RDS_INSTANCE_IDENTIFIER: "",
  DB_LOAD_GATE_EBS_SIGNAL: "disabled",
  DB_LOAD_GATE_BUSY_WINDOWS: "[]",
} as const;
