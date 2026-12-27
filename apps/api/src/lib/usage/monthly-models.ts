import { countDistinct, sql } from "drizzle-orm";

import { getModelRate, MODEL_RATE_UNITS_PER_USD } from "@stll/ai-catalog";

import { usageEvents as events, workspaces } from "@/api/db/schema";
import type { Transaction } from "@/api/db/types";
import {
  MIN_CONTRIBUTORS,
  visibleActivity,
} from "@/api/lib/usage/visible-activity";
import type { ActivityReader } from "@/api/lib/usage/visible-activity";

const MAX_MODEL_ROWS = 100;

type ModelSpend = {
  direct: boolean;
  name: string | null;
  estimate: string | null;
  tokens: string | null;
};

const modelCost = ({ direct, name, estimate, tokens }: ModelSpend) => {
  if (!direct) {
    return { type: "included" } as const;
  }
  if (
    name === null ||
    estimate === null ||
    tokens === null ||
    getModelRate(name) === undefined
  ) {
    return { type: "no_price" } as const;
  }
  return { type: "estimated", usd: estimate } as const;
};

export const monthlyModelQuery = (tx: Transaction, reader: ActivityReader) => {
  const scope = visibleActivity(reader);
  // A deployment label is chosen by the organization and may identify a person.
  const model = sql<
    string | null
  >`case when ${events.modelProvider} in ('openai_compatible', 'azure_foundry') then null else ${events.modelId} end`;
  return tx
    .select({
      provider: events.modelProvider,
      model,
      direct: events.isByok,
      contributors: countDistinct(events.userId),
      // Cache and reasoning are already included. A missing component makes
      // the total unknown, even when other calls reported complete counts.
      tokens: sql<
        string | null
      >`case when count(${events.inputTokens}) = count(*)
      and count(${events.outputTokens}) = count(*)
      then (sum(${events.inputTokens})::numeric + sum(${events.outputTokens}))::text end`,
      // Use the metering basis recorded at the time of each call,
      // never the allowance, action floor, or a price from a later month.
      estimate: sql<string | null>`case when ${events.isByok}
      and count(${events.rawUsageMicroUnits}) = count(*)
      and bool_and(${events.serviceTier} = 'standard' and ${events.requestedModelId} is null)
      then round(sum(${events.rawUsageMicroUnits}) / ${MODEL_RATE_UNITS_PER_USD}::numeric, 5)::text end`,
    })
    .from(events)
    .innerJoin(workspaces, scope.matter)
    .where(scope.where)
    .groupBy(events.modelProvider, model, events.isByok)
    .orderBy(events.modelProvider, model, events.isByok)
    .limit(MAX_MODEL_ROWS + 1);
};

export const readMonthlyModels = async (
  tx: Transaction,
  reader: ActivityReader,
) => {
  const rows = await monthlyModelQuery(tx, reader);
  if (rows.length === 0) {
    return { type: "empty" } as const;
  }
  if (rows.length > MAX_MODEL_ROWS) {
    return { type: "too_many_models" } as const;
  }
  if (
    reader.audience.type === "organization" &&
    rows.some((row) => row.contributors < MIN_CONTRIBUTORS)
  ) {
    return { type: "withheld" } as const;
  }
  const recorded = rows.flatMap(
    ({ provider, model: name, direct, tokens, estimate }) => {
      if (provider === null) {
        return [];
      }
      const measurement =
        tokens === null
          ? ({ type: "not_reported" } as const)
          : ({ type: "reported", total: tokens } as const);
      const cost = modelCost({ direct, name, estimate, tokens });
      return [{ provider, model: name, tokens: measurement, cost }];
    },
  );
  if (recorded.length === 0) {
    return { type: "before_recording" } as const;
  }
  return {
    type: "recorded",
    partial: recorded.length < rows.length,
    rows: recorded,
  } as const;
};
