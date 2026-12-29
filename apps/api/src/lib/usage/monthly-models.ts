import { countDistinct, sql } from "drizzle-orm";

import { getModelRate, MODEL_RATE_UNITS_PER_USD } from "@stll/ai-catalog";

import { usageEvents as events, workspaces } from "@/api/db/schema";
import type { Transaction } from "@/api/db/types";
import { boundedReadLimit, readBounded } from "@/api/lib/db/read-bounded";
import {
  isOpenFirmMonth,
  isProtected,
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

export const monthlyModelQuery = (
  tx: Transaction,
  reader: ActivityReader,
  limit = boundedReadLimit(MAX_MODEL_ROWS),
) => {
  const scope = visibleActivity(reader);
  // A deployment label is chosen by the organization and may identify a person.
  const model = sql<
    string | null
  >`case when ${events.modelProvider} in ('openai_compatible', 'azure_foundry') then null else ${events.modelId} end`;
  const perMatter = tx
    .select({
      provider: events.modelProvider,
      model: model.as("model_name"),
      direct: events.isByok,
      contributors: countDistinct(events.userId).as("people"),
      // Cache and reasoning are already included. A missing component makes
      // the total unknown, even when other calls reported complete counts.
      tokens: sql<
        string | null
      >`case when count(${events.inputTokens}) = count(*)
      and count(${events.outputTokens}) = count(*)
      then (sum(${events.inputTokens})::numeric + sum(${events.outputTokens}))::text end`.as(
        "reported_tokens",
      ),
      // Use the metering basis recorded at the time of each call,
      // never the allowance, action floor, or a price from a later month.
      estimate: sql<string | null>`case when ${events.isByok}
      and count(${events.rawUsageMicroUnits}) = count(*)
      and bool_and(${events.serviceTier} = 'standard' and ${events.requestedModelId} is null)
      then round(sum(${events.rawUsageMicroUnits}) / ${MODEL_RATE_UNITS_PER_USD}::numeric, 5)::text end`.as(
        "estimate_usd",
      ),
    })
    .from(events)
    .leftJoin(workspaces, scope.matter)
    .where(scope.where)
    .groupBy(
      events.modelProvider,
      model,
      events.isByok,
      events.workspaceId,
      events.formerMatterGroup,
    )
    .as("per_matter");
  // A change in access can remove a whole matter from a later read. Each
  // contributing matter must independently clear the threshold.
  return tx
    .select({
      provider: perMatter.provider,
      model: perMatter.model,
      direct: perMatter.direct,
      contributors: sql<number>`min(${perMatter.contributors})`.mapWith(Number),
      tokens: sql<
        string | null
      >`case when count(${perMatter.tokens}) = count(*) then sum(${perMatter.tokens}::numeric)::text end`,
      estimate: sql<
        string | null
      >`case when count(${perMatter.estimate}) = count(*) then sum(${perMatter.estimate}::numeric)::text end`,
    })
    .from(perMatter)
    .groupBy(perMatter.provider, perMatter.model, perMatter.direct)
    .orderBy(perMatter.provider, perMatter.model, perMatter.direct)
    .limit(limit);
};

export const readMonthlyModels = async (
  tx: Transaction,
  reader: ActivityReader,
) => {
  if (isOpenFirmMonth(reader)) {
    return { type: "withheld" } as const;
  }
  const result = await readBounded(
    (limit) => monthlyModelQuery(tx, reader, limit),
    MAX_MODEL_ROWS,
  );
  if (result.type === "overflow") {
    return isProtected(reader)
      ? ({ type: "withheld" } as const)
      : ({ type: "too_many_models" } as const);
  }
  const { rows } = result;
  if (rows.length === 0) {
    return isProtected(reader)
      ? ({ type: "withheld" } as const)
      : ({ type: "empty" } as const);
  }
  if (
    isProtected(reader) &&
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
