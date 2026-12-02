import { Result } from "better-result";
import { Temporal } from "temporal-polyfill/full";

import { readBodyJsonWithIdleDeadline } from "@stll/fetch/body-reader";

import { encodeRegistryComponent } from "../shared/encode-registry-component.js";
import { isRecord } from "../shared/guards.js";
import { performRegistryRequest } from "../shared/http.js";
import type { RegistryRequestObservation } from "../shared/request-observer.js";
import {
  EntityCheckCancelledError,
  EntityCheckUnavailableError,
  unavailable,
} from "./result.js";
import type {
  EntityCheckSource,
  EntityCheckSourceError,
  SourceAnswer,
} from "./result.js";

const BASE = "https://wykazpodatnikowvat.mf.gov.pl/api2/status/nip";
const PUBLISHER_ZONE = "Europe/Warsaw";

export const PL_VAT_STATUS_SOURCE: EntityCheckSource = {
  name: "Wykaz podatników VAT (WL2)",
  authority: "Ministerstwo Finansów",
  url: "https://www.gov.pl/web/kas/api-wykazu-podatnikow-vat",
};

export const PL_VAT_STATUSES = [
  "active",
  "exempt",
  "not-listed",
  "not-registered",
] as const;

export type PlVatStatusRecord = {
  publisherRequestId: string;
  requestedDate: string;
  vatStatus: (typeof PL_VAT_STATUSES)[number];
};

type PlVatAnswer = SourceAnswer<never, null>;
type PlVatResult = Result<PlVatAnswer, EntityCheckSourceError>;

const statusSubject = (value: unknown) => {
  const result = isRecord(value) ? value["result"] : null;
  const subject = isRecord(result) ? result["subject"] : null;
  return isRecord(subject) ? subject : null;
};

const malformed = () =>
  unavailable({
    reason: "malformed-response",
    message: "The Polish VAT register returned an invalid answer",
  });

const parseAnswer = (
  value: unknown,
  nip: string,
  date: string,
): PlVatResult => {
  const subject = statusSubject(value);
  if (subject === null) {
    return malformed();
  }
  const code = subject["statusCode"];
  if (code === "I" || code === "D" || code === "X") {
    return unavailable({
      reason: "source-error",
      message: "The Polish VAT register declined the query",
      detail: code,
    });
  }
  const publisherDate = date.split("-").toReversed().join("-");
  if (
    subject["nip"] !== nip ||
    subject["requestedDate"] !== publisherDate ||
    typeof subject["requestId"] !== "string" ||
    !/^[a-z0-9-]{1,128}$/iu.test(subject["requestId"])
  ) {
    return malformed();
  }
  const evidence = {
    publisherRequestId: subject["requestId"],
    requestedDate: date,
  };
  switch (code) {
    case "B":
    case "N": {
      return Result.ok({
        type: "not-registered",
        sourceDataAsOf: null,
        vatRegistration: {
          ...evidence,
          vatStatus: code === "B" ? "not-listed" : "not-registered",
        },
      });
    }
    case "C":
    case "Z": {
      return Result.ok({
        type: "clear",
        sourceDataAsOf: null,
        record: null,
        vatRegistration: {
          ...evidence,
          vatStatus: code === "C" ? "active" : "exempt",
        },
      });
    }
    default: {
      return malformed();
    }
  }
};

type CheckOptions = {
  nip: string;
  asOf?: string | undefined;
  signal: AbortSignal | undefined;
  observer: RegistryRequestObservation;
  /** Reserves one request from the transport's shared publisher budget. */
  reserveRequest?: ((signal?: AbortSignal) => Promise<boolean>) | undefined;
};

export const checkPlVatStatus = async ({
  nip,
  asOf,
  signal,
  observer,
  reserveRequest,
}: CheckOptions): Promise<PlVatResult> => {
  const requestedDate =
    asOf ?? Temporal.Now.plainDateISO(PUBLISHER_ZONE).toString();
  const url = new URL(`${BASE}/${encodeRegistryComponent(nip)}`);
  url.searchParams.set("date", requestedDate);
  const timeout = AbortSignal.timeout(10_000);
  const requestSignal =
    signal === undefined ? timeout : AbortSignal.any([signal, timeout]);
  const timedOut = () => timeout.aborted;
  const unavailableTimeout = () =>
    unavailable({
      reason: "timeout",
      message: "The Polish VAT register timed out",
    });
  const cancelled = () =>
    Result.err(
      new EntityCheckCancelledError({
        message: "The VAT status check was cancelled",
      }),
    );

  if (signal?.aborted) {
    return cancelled();
  }
  if (reserveRequest !== undefined) {
    const reserved = await Result.tryPromise(
      async () => await reserveRequest(requestSignal),
    );
    if (signal?.aborted) {
      return cancelled();
    }
    if (reserved.isErr() || !reserved.value) {
      return unavailable({
        reason: "source-error",
        message: "The Polish VAT register's request budget is unavailable",
        detail: "request-budget",
      });
    }
  }
  const response = await Result.tryPromise(
    async () =>
      await performRegistryRequest({
        url: url.href,
        observer,
        signal: requestSignal,
        init: { headers: { Accept: "application/json" }, redirect: "error" },
        wrapRequestError: () =>
          new EntityCheckUnavailableError({
            message: "The VAT status request failed",
            reason: "network",
            detail: null,
          }),
      }),
  );
  if (signal?.aborted) {
    return cancelled();
  }
  if (timedOut()) {
    return unavailableTimeout();
  }
  if (response.isErr()) {
    return unavailable({
      reason: "network",
      message: "The Polish VAT register could not be reached",
    });
  }
  if (!response.value.ok) {
    return unavailable({
      reason: "http-error",
      message: "The Polish VAT register returned an HTTP error",
      detail: String(response.value.status),
    });
  }
  const body = await Result.tryPromise(
    async () =>
      await readBodyJsonWithIdleDeadline(response.value, {
        idleMs: 3000,
        maxBytes: 32 * 1024,
        signal: requestSignal,
      }),
  );
  if (signal?.aborted) {
    return cancelled();
  }
  if (
    timedOut() ||
    (body.isErr() &&
      body.error.cause instanceof DOMException &&
      body.error.cause.name === "TimeoutError")
  ) {
    return unavailableTimeout();
  }
  return body.isOk()
    ? parseAnswer(body.value, nip, requestedDate)
    : malformed();
};
