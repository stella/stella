/**
 * The load gate protects a database other people are using. A fixture database
 * has no other users and no RDS volume, so its migrations run without the busy
 * windows and the disk signal: what a fixture builds then depends on neither
 * the hour nor the settings it was started with.
 *
 * Call it before any module that reads the API environment loads; some parse
 * it once.
 */
export const configureFixtureLoadGate = (
  environment: Record<string, string | undefined>,
): void => {
  environment["DB_LOAD_GATE_BUSY_WINDOWS"] = "[]";
  environment["DB_LOAD_GATE_EBS_SIGNAL"] = "disabled";
  delete environment["DB_LOAD_GATE_RDS_INSTANCE_IDENTIFIER"];
};
