import { configureFixtureLoadGate } from "../src/tests/test-database-environment";

configureFixtureLoadGate(process.env);

// Loaded after the settings above: the migrator's modules parse them once.
const { writeRolePrivilegeCensus } =
  await import("@/api/lib/db/role-privilege-census");
const { withMigratedRolePrivilegeCensus } =
  await import("@/api/tests/helpers/role-privilege-census-fixture");

const directory = process.argv.at(2);

await withMigratedRolePrivilegeCensus((_database, census) => {
  writeRolePrivilegeCensus(census, directory);
});
