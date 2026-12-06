// The provider request schema suite runs as several test files, each owning
// the conversations of some target providers, so no one process holds every
// conversation (`provider-request-schemas-shard.ts`). This module stays free
// of the suite's imports: the batch planner reads it.

/** How many test files the provider request schema suite is split into. */
export const PROVIDER_REQUEST_SCHEMA_SHARD_COUNT = 3;

/** The test file of shard `index`, relative to `apps/api`. */
export const providerRequestSchemaShardPath = (index: number): string =>
  `src/handlers/chat/provider-request-schemas-${String(index)}.integration.test.ts`;

/** Every shard's test file, relative to `apps/api`. */
export const PROVIDER_REQUEST_SCHEMA_SHARD_PATHS: readonly string[] =
  Array.from({ length: PROVIDER_REQUEST_SCHEMA_SHARD_COUNT }, (_, index) =>
    providerRequestSchemaShardPath(index),
  );

/** Whether shard `index` owns the provider at `providerIndex` in the
 *  catalog's provider list: each provider belongs to exactly one shard. */
export const ownsProviderIndex = (
  index: number,
  providerIndex: number,
): boolean => providerIndex % PROVIDER_REQUEST_SCHEMA_SHARD_COUNT === index;
