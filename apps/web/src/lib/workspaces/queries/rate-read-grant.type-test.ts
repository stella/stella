import { expectTypeOf } from "bun:test";

import type { RateReadGrant } from "@/lib/workspaces/queries/rate-read-grant";
import type { ResolvedRateOptions } from "@/lib/workspaces/queries/rates";

// A lookup without the proof is rejected.
expectTypeOf<
  Omit<ResolvedRateOptions, "grant">
>().not.toExtend<ResolvedRateOptions>();

// Neither a permission check's answer nor a look-alike is the proof.
expectTypeOf<boolean>().not.toExtend<RateReadGrant>();
expectTypeOf<Record<string, true>>().not.toExtend<RateReadGrant>();
