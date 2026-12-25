export const API_TEST_SHARD_IDS = [
  "api-1",
  "api-2",
  "api-3",
  "api-4",
  "api-5",
  "api-6",
  "api-7",
  "api-8",
  "api-9",
  "api-10",
  "api-11",
  "api-12",
] as const;

type FullTestJobShard = (typeof API_TEST_SHARD_IDS)[number] | "rest" | "web";

export const FULL_TEST_JOB_SHARDS = [
  ...API_TEST_SHARD_IDS,
  "rest",
  "web",
] satisfies FullTestJobShard[];

export const isApiTestShardId = (
  value: string,
): value is (typeof API_TEST_SHARD_IDS)[number] =>
  API_TEST_SHARD_IDS.some((shard) => shard === value);

export const fullTestPlan = () => ({
  matrix: { shard: FULL_TEST_JOB_SHARDS },
  apiShardCount: API_TEST_SHARD_IDS.length,
});

if (import.meta.main) {
  const plan = fullTestPlan();
  process.stdout.write(
    `ci_tests_matrix=${JSON.stringify(plan.matrix)}\napi_test_shards=${plan.apiShardCount}\n`,
  );
}
