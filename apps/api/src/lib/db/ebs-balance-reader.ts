import { Result, TaggedError } from "better-result";
import * as v from "valibot";

import { Temporal } from "@stll/time";

import { loadGateHealthConfig } from "@/api/env-online-index";
import { resolveAwsRegion, sendSignedAwsRequest } from "@/api/lib/aws/sigv4";

export class EbsBalanceReadError extends TaggedError("EbsBalanceReadError")<{
  message: string;
  cause?: unknown;
}> {}

type MetricDataQuery = {
  Id: string;
  ReturnData: boolean;
  MetricStat: {
    Metric: {
      Namespace: string;
      MetricName: string;
      Dimensions: { Name: string; Value: string }[];
    };
    Period: number;
    Stat: string;
  };
};

export type GetMetricDataInput = {
  StartTime: Date;
  EndTime: Date;
  ScanBy: "TimestampDescending" | "TimestampAscending";
  MetricDataQueries: MetricDataQuery[];
};

type MetricDataResult = {
  Id?: string;
  StatusCode?: string;
  Timestamps?: Date[];
  Values?: number[];
};

export type GetMetricDataOutput = {
  MetricDataResults?: MetricDataResult[];
};

type MetricClient = {
  send: (
    command: { input: GetMetricDataInput },
    options: { abortSignal: AbortSignal },
  ) => Promise<GetMetricDataOutput>;
};

const CLOUDWATCH_MAX_RESPONSE_BYTES = 256 * 1024;

const wireMetricDataResultSchema = v.object({
  Id: v.optional(v.string()),
  StatusCode: v.optional(v.string()),
  Timestamps: v.optional(v.array(v.number())),
  Values: v.optional(v.array(v.number())),
});

const wireGetMetricDataResponseSchema = v.object({
  MetricDataResults: v.optional(v.array(wireMetricDataResultSchema)),
});

const fetchCloudWatchMetricData = async (
  input: GetMetricDataInput,
  abortSignal: AbortSignal,
  timeoutMs: number,
): Promise<Result<GetMetricDataOutput, EbsBalanceReadError>> => {
  const region = resolveAwsRegion();
  if (region.isErr()) {
    return Result.err(
      new EbsBalanceReadError({
        message: "EBS metric request failed",
        cause: region.error,
      }),
    );
  }
  const response = await sendSignedAwsRequest({
    method: "POST",
    url: `https://monitoring.${region.value}.amazonaws.com/`,
    region: region.value,
    service: "monitoring",
    headers: {
      "content-type": "application/x-amz-json-1.0",
      "x-amz-target": "GraniteServiceVersion20100801.GetMetricData",
    },
    body: JSON.stringify({
      StartTime: Math.floor(input.StartTime.getTime() / 1000),
      EndTime: Math.floor(input.EndTime.getTime() / 1000),
      ScanBy: input.ScanBy,
      MetricDataQueries: input.MetricDataQueries,
    }),
    maxBytes: CLOUDWATCH_MAX_RESPONSE_BYTES,
    timeoutMs,
    signal: abortSignal,
  });
  if (response.isErr()) {
    return Result.err(
      new EbsBalanceReadError({
        message: "EBS metric request failed",
        cause: response.error,
      }),
    );
  }
  const decoded = Result.try((): unknown =>
    JSON.parse(
      new TextDecoder("utf-8", { fatal: true }).decode(response.value.body),
    ),
  );
  if (decoded.isErr()) {
    return Result.err(
      new EbsBalanceReadError({
        message: "EBS metric request failed",
        cause: decoded.error,
      }),
    );
  }
  const parsed = v.safeParse(wireGetMetricDataResponseSchema, decoded.value);
  if (!parsed.success) {
    return Result.err(
      new EbsBalanceReadError({
        message: "CloudWatch metric response did not match the expected shape",
      }),
    );
  }
  const results = parsed.output.MetricDataResults?.map((entry) => ({
    ...(entry.Id === undefined ? {} : { Id: entry.Id }),
    ...(entry.StatusCode === undefined ? {} : { StatusCode: entry.StatusCode }),
    ...(entry.Values === undefined ? {} : { Values: entry.Values }),
    ...(entry.Timestamps === undefined
      ? {}
      : { Timestamps: entry.Timestamps.map((sec) => new Date(sec * 1000)) }),
  }));
  return Result.ok(results === undefined ? {} : { MetricDataResults: results });
};

type EbsBalanceReaderOptions = {
  instanceIdentifier: string;
  client?: MetricClient;
  clock?: () => number;
  timeoutMs?: number;
  timeoutSignal?: (timeoutMs: number) => AbortSignal;
  maxStalenessMs?: number;
};

const METRICS = {
  byte_balance: "EBSByteBalance%",
  io_balance: "EBSIOBalance%",
} as const;
const PERIOD_SECONDS = 300;

const newestPoint = (
  result: MetricDataResult | undefined,
  maximumValue = 100,
) => {
  if (result?.StatusCode !== "Complete" || result.Timestamps === undefined) {
    return Result.err(
      new EbsBalanceReadError({
        message: "EBS metric response is incomplete",
      }),
    );
  }
  let newest: { value: number; timestamp: number } | undefined;
  for (const [index, timestamp] of result.Timestamps.entries()) {
    const value = result.Values?.at(index);
    const time = timestamp.getTime();
    if (
      value === undefined ||
      !Number.isFinite(value) ||
      value < 0 ||
      value > maximumValue ||
      !Number.isFinite(time)
    ) {
      return Result.err(
        new EbsBalanceReadError({
          message: "EBS metric datapoint is invalid",
        }),
      );
    }
    if (newest === undefined || time > newest.timestamp) {
      newest = { value, timestamp: time };
    }
  }
  if (newest === undefined) {
    return Result.err(
      new EbsBalanceReadError({ message: "EBS metric has no datapoints" }),
    );
  }
  return Result.ok(newest);
};

/** Region and credentials use the SDK provider chain; freshness belongs to the gate. */
export const createEbsBalanceReader = ({
  instanceIdentifier,
  client: injectedClient,
  clock = () => Temporal.Now.instant().epochMilliseconds,
  timeoutMs = loadGateHealthConfig().readTimeoutMs,
  timeoutSignal = (duration) => AbortSignal.timeout(duration),
  maxStalenessMs = loadGateHealthConfig().maxStalenessMs,
}: EbsBalanceReaderOptions) => {
  const client = injectedClient;
  return async () => {
    if (instanceIdentifier.trim() === "") {
      return Result.err(
        new EbsBalanceReadError({
          message: "An RDS instance identifier is required for EBS metrics",
        }),
      );
    }
    const now = clock();
    const input: GetMetricDataInput = {
      StartTime: new Date(now - maxStalenessMs - PERIOD_SECONDS * 1000),
      EndTime: new Date(now),
      ScanBy: "TimestampDescending",
      MetricDataQueries: Object.entries(METRICS).map(([Id, MetricName]) => ({
        Id,
        ReturnData: true,
        MetricStat: {
          Metric: {
            Namespace: "AWS/RDS",
            MetricName,
            Dimensions: [
              {
                Name: "DBInstanceIdentifier",
                Value: instanceIdentifier,
              },
            ],
          },
          Period: PERIOD_SECONDS,
          Stat: "Minimum",
        },
      })),
    };
    const abortSignalResult = Result.try({
      try: () => timeoutSignal(timeoutMs),
      catch: (cause) =>
        new EbsBalanceReadError({
          message: "EBS metric timeout signal failed",
          cause,
        }),
    });
    if (abortSignalResult.isErr()) {
      return abortSignalResult;
    }
    const abortSignal = abortSignalResult.value;
    const request =
      client === undefined
        ? await fetchCloudWatchMetricData(input, abortSignal, timeoutMs)
        : await Result.tryPromise({
            try: async () => await client.send({ input }, { abortSignal }),
            catch: (cause) =>
              new EbsBalanceReadError({
                message: "EBS metric request failed",
                cause,
              }),
          });
    if (request.isErr()) {
      return request;
    }
    const response = request.value;
    const byte = newestPoint(
      response.MetricDataResults?.find(({ Id }) => Id === "byte_balance"),
    );
    if (byte.isErr()) {
      return byte;
    }
    const io = newestPoint(
      response.MetricDataResults?.find(({ Id }) => Id === "io_balance"),
    );
    if (io.isErr()) {
      return io;
    }
    return Result.ok({
      byteBalancePct: byte.value.value,
      ioBalancePct: io.value.value,
      // Using the older timestamp prevents one fresh metric from hiding a stale partner.
      observedAt: new Date(
        Math.min(byte.value.timestamp, io.value.timestamp),
      ).toISOString(),
    });
  };
};

const FREE_STORAGE_MAX_AGE_MS = 5 * 60_000;

export type RdsFreeStorageReading =
  | { type: "available"; freeBytes: number }
  | {
      type: "unavailable";
      reason: "request-failed" | "invalid-sample" | "stale-sample";
    };

export const createRdsFreeStorageReader = (
  instanceIdentifier: string,
  injectedClient?: MetricClient,
  clock = () => Temporal.Now.instant().epochMilliseconds,
) => {
  const client = injectedClient;
  return async (): Promise<RdsFreeStorageReading> => {
    const now = clock();
    const readTimeoutMs = loadGateHealthConfig().readTimeoutMs;
    const input: GetMetricDataInput = {
      StartTime: new Date(now - FREE_STORAGE_MAX_AGE_MS),
      EndTime: new Date(now),
      ScanBy: "TimestampDescending",
      MetricDataQueries: [
        {
          Id: "free_storage",
          ReturnData: true,
          MetricStat: {
            Metric: {
              Namespace: "AWS/RDS",
              MetricName: "FreeStorageSpace",
              Dimensions: [
                {
                  Name: "DBInstanceIdentifier",
                  Value: instanceIdentifier,
                },
              ],
            },
            Period: 60,
            Stat: "Minimum",
          },
        },
      ],
    };
    const abortSignal = AbortSignal.timeout(readTimeoutMs);
    const response =
      client === undefined
        ? await fetchCloudWatchMetricData(input, abortSignal, readTimeoutMs)
        : await Result.tryPromise({
            try: async () => await client.send({ input }, { abortSignal }),
            catch: (cause: unknown) => cause,
          });
    if (response.isErr()) {
      return { type: "unavailable", reason: "request-failed" };
    }
    const point = newestPoint(
      response.value.MetricDataResults?.find(({ Id }) => Id === "free_storage"),
      Number.MAX_SAFE_INTEGER,
    );
    if (point.isErr()) {
      return { type: "unavailable", reason: "invalid-sample" };
    }
    const validatedAt = clock();
    if (
      point.value.timestamp > validatedAt ||
      point.value.timestamp < validatedAt - FREE_STORAGE_MAX_AGE_MS
    ) {
      return { type: "unavailable", reason: "stale-sample" };
    }
    return { type: "available", freeBytes: Math.floor(point.value.value) };
  };
};
