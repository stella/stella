// Passive regression fixture for
// `mutation-writes-type-only/mutation-writes-type-only`: every value load of
// the resource mutation writes is reported once; a type import is not.

// oxlint-disable-next-line mutation-writes-type-only/mutation-writes-type-only -- a value import of the writes
import { RESOURCE_MUTATION_WRITES } from "../../apps/web/src/lib/workspaces/realtime-mutation-writes";
// expect-clean: mutation-writes-type-only/mutation-writes-type-only
import type { RESOURCE_MUTATION_WRITES as Writes } from "../../apps/web/src/lib/workspaces/realtime-mutation-writes";

// oxlint-disable-next-line mutation-writes-type-only/mutation-writes-type-only -- a dynamic import of the writes
const later = import("../../apps/web/src/lib/workspaces/realtime-mutation-writes");

export type WriteNames = keyof typeof Writes;
export { later, RESOURCE_MUTATION_WRITES };
