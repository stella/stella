import { panic } from "better-result";
import { test } from "bun:test";
import { deepStrictEqual, notDeepStrictEqual, ok } from "node:assert";

import { isUuid } from "@stll/uuid-codec";

import type { HandlerConfig } from "@/api/http/handler-config-types";
import { unwrapStatus } from "@/api/http/status";
import { isRecord } from "@/api/lib/type-guards";

import type { StoredDelivery } from "./verify-stored-delivery";
import type { ExpectedUploadSlot } from "./verify-upload-slot";

type Subject<Input> = { handler: (input: Input) => unknown };
type Refusal = {
  code: number;
  response: unknown;
  /** Live receipt from the dependency that injects the failure. */
  fault?: { readonly triggered: boolean };
};
const expectedRefusal = ({ code, response, fault }: Refusal) => {
  ok(
    Number.isInteger(code) && code >= 400 && code < 600,
    "expected an HTTP refusal",
  );
  ok(
    code < 500 || fault !== undefined,
    "server failure requires an injected fault",
  );
  return { code, value: response };
};

const receiptHeader = "Idempotency-Key";
const AUTH_PROVIDER_ID = /^[a-z0-9]{32}$/iu;

const prepareReceipt = (
  input: unknown,
  first?: { request: Request; key: string },
) => {
  ok(
    isRecord(input) && input["request"] instanceof Request,
    "expected a request for receipt replay",
  );
  const { request } = input;
  const supplied = request.headers.get(receiptHeader);
  const key = supplied ?? first?.key ?? Bun.randomUUIDv7();
  if (first) {
    ok(request !== first.request, "replay requires a fresh Request");
    deepStrictEqual(key, first.key, "replay changed the idempotency key");
  }
  request.headers.set(receiptHeader, key);
  return { request, key };
};

export const verifyStoredResponse = async (
  answer: unknown,
  { value, code = 200 }: { value: unknown; code?: number | undefined },
) => {
  ok(answer instanceof Response, "expected a stored response");
  deepStrictEqual(
    answer.headers.get("Idempotency-Replayed"),
    "true",
    "missing replay header",
  );
  deepStrictEqual(answer.status, code, "unexpected replay status");
  deepStrictEqual(
    await answer.json(),
    // The stored HTTP receipt serializes Dates as ISO strings.
    await Response.json(value).json(),
    "unexpected replay body",
  );
};

type Attempt<Input, Replay = "same-success" | "stored-response" | Refusal> =
  { retry: Input; replay?: never } | { retry: () => Input; replay: Replay };

/** A creation answers a repeat from its HTTP receipt or, where it finds what
 *  the first request created, with that same record. */
type CreationReplay = "stored-response" | "same-record";

type CreatedResponse = {
  /** The key of the created ID, or of its row for `readStoredRows`. */
  idKey: string;
  /** The property holding the created record, or a list of just it. A path
   *  names a record nested deeper. */
  idIn?: string | readonly string[];
  expected: (id: string) => unknown;
  /** The auth provider mints an organization's ID, which is no UUID. */
  idFormat?: "auth-provider";
  /** The answer holds whole rows: their generated columns, by response key. */
  readStoredRows?: (
    id: string,
  ) => Promise<Record<string, Record<string, unknown>>>;
  readStoredFileId?: (entityId: string) => Promise<string>;
  readStoredFieldId?: (entityId: string) => Promise<string>;
  /** Further records the answer names beside the created one: their
   *  generated IDs, by response key. */
  readStoredIds?: (id: string) => Promise<Record<string, string>>;
  /** The size of the generated file, whose bytes differ per run. */
  readStoredSizeBytes?: (id: string) => Promise<number>;
  timestampFormat?: "date" | "iso";
  /** The response's name for the creation time, when it has its own. */
  createdAtKey?: string;
  readStoredTimestamps?: (
    id: string,
  ) => Promise<{ createdAt: Date; updatedAt?: Date }>;
};

/** Two records one write creates, named by two keys of the answer or by a list
 *  of their IDs beside other values. */
type CreatedPair = {
  state: (first: string, second: string) => unknown;
} & (
  | { keys: readonly [string, string]; list?: never; beside?: never }
  | { list: string; beside: Record<string, unknown>; keys?: never }
);

type Scenario<Input> = {
  read: () => Promise<unknown>;
  before: unknown;
  refused: Input;
  refusal: Refusal;
  /** What the refusal tells the person to do, done before the second attempt. */
  recover?: () => Promise<void>;
} & (
  | (Attempt<Input> &
      (
        | { success: unknown; storedSuccess?: never }
        | {
            /** Reads the answer back once written, for one that carries times
             *  the database stamped. `after` still states what was saved. */
            storedSuccess: () => Promise<unknown>;
            success?: never;
          }
      ) & {
        delivery?: never;
        uploadSlot?: never;
        after: unknown;
        created?: never;
        createdResponse?: never;
        createdPair?: never;
        seededIds?: never;
      })
  | {
      delivery: StoredDelivery;
      retry: Input;
      replay?: never;
      success?: never;
      storedSuccess?: never;
      after: unknown;
      created?: never;
      createdResponse?: never;
      createdPair?: never;
      seededIds?: never;
      uploadSlot?: never;
    }
  | {
      /** The answer reserves an upload; `after` is the state once it is used. */
      uploadSlot: ExpectedUploadSlot;
      retry: Input;
      replay?: never;
      delivery?: never;
      success?: never;
      storedSuccess?: never;
      after: unknown;
      created?: never;
      createdResponse?: never;
      createdPair?: never;
      seededIds?: never;
    }
  | (Attempt<Input, CreationReplay> & {
      delivery?: never;
      uploadSlot?: never;
      created?: never;
      createdResponse?: never;
      createdPair: CreatedPair;
      seededIds: readonly string[];
      success?: never;
      storedSuccess?: never;
      after?: never;
    })
  | (Attempt<Input, CreationReplay> & {
      delivery?: never;
      uploadSlot?: never;
      createdPair?: never;
      created: (id: string) => unknown;
      createdResponse?: CreatedResponse;
      seededIds: readonly string[];
      success?: never;
      storedSuccess?: never;
      after?: never;
    })
);
/** The two created IDs, by the key or the place in the list that names them. */
const createdPairIn = (value: unknown, list: string): unknown => {
  const ids = isRecord(value) ? value[list] : undefined;
  return Array.isArray(ids) && ids.length === 2
    ? Object.fromEntries(ids.entries())
    : undefined;
};

/** The created ID an answer names, or the one of the row it holds. */
const createdIdIn = (
  value: unknown,
  { idKey, inRow }: { idKey: string; inRow: boolean },
): unknown => {
  const named = isRecord(value) ? value[idKey] : undefined;
  return inRow && isRecord(named) ? named["id"] : named;
};

type Setup<Input> = (
  verify: (scenario: Scenario<Input>) => Promise<void>,
) => Promise<void>;

const createdRecordOf = (
  answer: unknown,
  { idIn = [] }: { idIn?: CreatedResponse["idIn"] | undefined } = {},
) => {
  const path = typeof idIn === "string" ? [idIn] : idIn;
  let held = answer;
  for (const key of path) {
    held = isRecord(held) ? held[key] : undefined;
  }
  if (path.length === 0 || !Array.isArray(held)) {
    return held;
  }
  const records: readonly unknown[] = held;
  return records.length === 1 ? records[0] : undefined;
};

/** The expected answer completed with the values the database and the file
 *  store generated, each read back by ID. */
const withStoredFields = async ({
  createdResponse,
  response: declared,
  id,
}: {
  createdResponse: CreatedResponse;
  response: unknown;
  id: string;
}) => {
  let response = declared;
  if (createdResponse.readStoredRows) {
    const stored = await createdResponse.readStoredRows(id);
    ok(
      Object.keys(stored).length > 0,
      "expected the columns of a returned row",
    );
    ok(isRecord(response), "expected an answer of rows");
    const rows = new Map(Object.entries(response));
    for (const [key, columns] of Object.entries(stored)) {
      const row = rows.get(key);
      ok(isRecord(row), `the answer has no row ${key}`);
      ok(
        Object.keys(columns).every((column) => !(column in row)),
        "omit the generated columns from the static response",
      );
      rows.set(key, { ...row, ...columns });
    }
    response = Object.fromEntries(rows);
  }
  if (createdResponse.readStoredFieldId) {
    ok(
      isRecord(response) && !("fieldId" in response),
      "omit the generated field ID from the static response",
    );
    const fieldId = await createdResponse.readStoredFieldId(id);
    ok(
      isUuid(fieldId) && fieldId !== id,
      "expected a distinct persisted field ID",
    );
    response = { ...response, fieldId };
  }
  if (createdResponse.readStoredFileId) {
    ok(
      isRecord(response) && !("fileId" in response),
      "omit the generated file ID",
    );
    const fileId = await createdResponse.readStoredFileId(id);
    ok(
      isUuid(fileId) && fileId !== id && fileId !== response["fieldId"],
      "expected a distinct persisted file ID",
    );
    response = { ...response, fileId };
  }
  if (createdResponse.readStoredIds) {
    const stored = await createdResponse.readStoredIds(id);
    ok(isRecord(response), "expected an answer naming its records");
    const declaredKeys = new Set(Object.keys(response));
    const keys = Object.keys(stored);
    ok(
      keys.length > 0 && keys.every((key) => !declaredKeys.has(key)),
      "omit the generated IDs from the static response",
    );
    const recordIds = [id, ...Object.values(stored)];
    ok(
      recordIds.every(isUuid) && new Set(recordIds).size === recordIds.length,
      "expected distinct persisted IDs",
    );
    response = { ...response, ...stored };
  }
  if (createdResponse.readStoredSizeBytes) {
    ok(
      isRecord(response) && !("sizeBytes" in response),
      "omit the generated size from the static response",
    );
    const sizeBytes = await createdResponse.readStoredSizeBytes(id);
    ok(sizeBytes > 0, "expected a stored file");
    response = { ...response, sizeBytes };
  }
  if (createdResponse.readStoredTimestamps) {
    const stored = await createdResponse.readStoredTimestamps(id);
    const { createdAt, updatedAt } = stored;
    ok(
      createdAt instanceof Date && Number.isFinite(createdAt.getTime()),
      "invalid stored createdAt",
    );
    ok(
      isRecord(response) &&
        !("createdAt" in response) &&
        !("updatedAt" in response),
      "omit database timestamps from the static response",
    );
    const format = (date: Date) =>
      createdResponse.timestampFormat === "iso" ? date.toISOString() : date;
    if ("updatedAt" in stored) {
      ok(
        updatedAt instanceof Date && Number.isFinite(updatedAt.getTime()),
        "invalid stored updatedAt",
      );
      response = {
        ...response,
        createdAt: format(createdAt),
        updatedAt: format(updatedAt),
      };
    } else {
      const { createdAtKey = "createdAt" } = createdResponse;
      ok(
        !(createdAtKey in response),
        "omit database timestamps from the static response",
      );
      response = { ...response, [createdAtKey]: format(createdAt) };
    }
  }
  return response;
};

// Only the byte reader is executable. Snapshot all expected values before the write.
const snapshotDelivery = (delivery: StoredDelivery | undefined) => {
  if (delivery === undefined) {
    return undefined;
  }
  const { readContents, ...expectation } = delivery;
  return { ...structuredClone(expectation), readContents };
};

/** What follows the address an answer hands out to the file behind it. */
const addressVerifier = (
  delivery: StoredDelivery | undefined,
  uploadSlot: ExpectedUploadSlot | undefined,
): ((value: unknown) => Promise<void>) | undefined => {
  const expectedDelivery = snapshotDelivery(delivery);
  if (expectedDelivery) {
    return async (value) => {
      const { verifyStoredDelivery } = await import("./verify-stored-delivery");
      await verifyStoredDelivery(value, expectedDelivery);
    };
  }
  return uploadSlot === undefined
    ? undefined
    : async (value) => {
        const { verifyUploadSlot } = await import("./verify-upload-slot");
        await verifyUploadSlot(value, uploadSlot);
      };
};

const observeAttempt = async <Input>(
  run: Subject<Input>["handler"],
  input: Input,
  fault: Refusal["fault"],
) => {
  if (fault) {
    deepStrictEqual(
      fault.triggered,
      false,
      "fault already triggered before attempt",
    );
  }
  const answer = await run(input);
  if (fault) {
    deepStrictEqual(
      fault.triggered,
      true,
      "attempt did not trigger the injected fault",
    );
  }
  return answer;
};

// Keep the oracle outside fixture code. A fixture owns setup and cleanup, but
// cannot substitute a successful response for an actual call to the handler.
export const verifyWrite = async <Input>(
  subject: Subject<Input> & {
    config?: Pick<HandlerConfig, "effect" | "idempotency"> & {
      accountScope?: unknown;
    };
  },
  setup: Setup<Input>,
) => {
  const run = subject.handler.bind(subject);
  // An account-level handler has no organization to keep the shared receipt in.
  const ownReceipts =
    subject.config?.idempotency?.type === "replay" &&
    subject.config.accountScope !== undefined;
  const receipts =
    subject.config?.idempotency?.type === "replay" && !ownReceipts;
  let started = 0;
  let completed = 0;
  await setup(
    async ({
      read,
      before,
      refused,
      refusal,
      recover,
      retry,
      replay,
      success,
      storedSuccess,
      delivery,
      uploadSlot,
      after,
      created,
      createdPair,
      createdResponse,
      seededIds,
    }) => {
      started++;
      if (receipts) {
        deepStrictEqual(
          replay,
          "stored-response",
          "receipt-enabled handler requires stored-response replay",
        );
      }
      ok(
        !ownReceipts || replay === "same-record",
        "a handler with its own receipts requires same-record replay",
      );
      // Snapshot the creation oracle with a probe ID before the handler can
      // mutate its inputs. Database timestamps are checked separately by ID.
      const probe = "<generated-id>";
      const secondProbe = "<second-generated-id>";
      const pairKeys = createdPair && (createdPair.keys ?? ["0", "1"]);
      const idKey = pairKeys?.[0] ?? createdResponse?.idKey ?? "id";
      const secondKey = pairKeys?.[1];
      const recordOf = (value: unknown) =>
        createdPair?.list === undefined
          ? createdRecordOf(value, createdResponse)
          : createdPairIn(value, createdPair.list);
      const inRow = createdResponse?.readStoredRows !== undefined;
      const responseFor = (id: string, second: string) => {
        if (createdPair?.list !== undefined) {
          return { ...createdPair.beside, [createdPair.list]: [id, second] };
        }
        if (secondKey !== undefined) {
          return { [idKey]: id, [secondKey]: second };
        }
        return createdResponse ? createdResponse.expected(id) : { id };
      };
      const stateFor = (id: string, second: string) => {
        if (createdPair) {
          return createdPair.state(id, second);
        }
        return created ? created(id) : after;
      };
      // A handler can mutate a fixture by reference. Freeze the expected
      // projections before either invocation can change the oracle.
      const verifyAddress = addressVerifier(delivery, uploadSlot);
      const expected = structuredClone({
        before,
        seededIds: new Set(seededIds),
        refusal: expectedRefusal(refusal),
        replay: typeof replay === "object" ? expectedRefusal(replay) : replay,
        success: unwrapStatus(success),
        response:
          created || createdPair ? responseFor(probe, secondProbe) : undefined,
        after: stateFor(probe, secondProbe),
      });
      // A missing target can make a no-op delete look successful when the
      // audit event alone changes. Check the seed through the same read path.
      deepStrictEqual(
        await read(),
        expected.before,
        "read did not match seeded state",
      );
      notDeepStrictEqual(
        expected.before,
        expected.after,
        "retry must change observable state",
      );
      ok(
        (expected.success.code === undefined ||
          (expected.success.code >= 200 && expected.success.code < 300)) &&
          (typeof success !== "object" ||
            success === null ||
            !("code" in success) ||
            typeof success.code !== "number" ||
            success.code < 400),
        "retry must succeed",
      );
      const rejected = await observeAttempt(run, refused, refusal.fault);
      deepStrictEqual(
        rejected instanceof Response
          ? { code: rejected.status, value: await rejected.json() }
          : unwrapStatus(rejected),
        expected.refusal,
        "unexpected refusal",
      );
      deepStrictEqual(
        await read(),
        expected.before,
        "refusal changed saved state",
      );
      if (recover) {
        await recover();
        // Otherwise the way out could make the change the retry must make.
        deepStrictEqual(
          await read(),
          expected.before,
          "recovery changed saved state",
        );
      }
      const first = replay === undefined ? retry : retry();
      const receipt = receipts ? prepareReceipt(first) : undefined;
      const result = unwrapStatus(await run(first));
      if (created || createdPair) {
        const { value } = result;
        const record = recordOf(value);
        ok(
          isRecord(record) && Object.hasOwn(record, idKey),
          "missing generated ID",
        );
        const id = createdIdIn(record, { idKey, inRow });
        ok(
          typeof id === "string" &&
            (createdResponse?.idFormat === "auth-provider"
              ? AUTH_PROVIDER_ID.test(id)
              : isUuid(id)),
          createdResponse?.idFormat === "auth-provider"
            ? "expected an ID the auth provider minted"
            : "expected a generated UUID",
        );
        ok(
          result.code === undefined ||
            (result.code >= 200 && result.code < 300),
          "creation must succeed",
        );
        deepStrictEqual(
          responseFor(probe, secondProbe),
          expected.response,
          "creation response oracle changed",
        );
        const expectedRecord = recordOf(expected.response);
        ok(
          createdIdIn(expectedRecord, { idKey, inRow }) === probe,
          "expected response must include the returned ID",
        );
        let second = secondProbe;
        if (secondKey !== undefined) {
          const candidate = record[secondKey];
          ok(
            typeof candidate === "string" && isUuid(candidate),
            "expected a second generated UUID",
          );
          ok(candidate !== id, "creation reused the first ID");
          ok(!expected.seededIds.has(candidate), "creation reused a seeded ID");
          second = candidate;
        }
        let response = responseFor(id, second);
        if (createdResponse) {
          response = await withStoredFields({ createdResponse, response, id });
        }
        deepStrictEqual(value, response, "unexpected creation response");
        ok(!expected.seededIds.has(id), "creation reused a seeded ID");
        deepStrictEqual(
          stateFor(probe, secondProbe),
          expected.after,
          "creation oracle changed",
        );
        const saved = stateFor(id, second);
        if (createdPair) {
          notDeepStrictEqual(
            saved,
            stateFor(probe, second),
            "expected state must include the first ID",
          );
          notDeepStrictEqual(
            saved,
            stateFor(id, secondProbe),
            "expected state must include the second ID",
          );
        }
        notDeepStrictEqual(
          saved,
          expected.after,
          "expected state must include the returned ID",
        );
        notDeepStrictEqual(
          saved,
          expected.before,
          "creation must change observable state",
        );
        expected.after = structuredClone(saved);
        if (replay !== undefined) {
          expected.success = {
            code: result.code,
            value: response,
          };
        }
      } else if (verifyAddress) {
        deepStrictEqual(result.code, undefined);
        await verifyAddress(result.value);
      } else {
        if (storedSuccess) {
          const value = await storedSuccess();
          ok(isRecord(value), "expected a stored answer");
          expected.success = structuredClone(unwrapStatus(value));
        }
        deepStrictEqual(result, expected.success);
      }
      deepStrictEqual(
        await read(),
        expected.after,
        "retry did not persist the expected state",
      );
      if (replay !== undefined) {
        const repeated = retry();
        if (receipt) {
          prepareReceipt(repeated, receipt);
        }
        ok(
          typeof first !== "object" || first === null || repeated !== first,
          "replay requires a fresh request context",
        );
        const answer = await observeAttempt(
          run,
          repeated,
          typeof replay === "object" ? replay.fault : undefined,
        );
        if (expected.replay === "stored-response") {
          await verifyStoredResponse(answer, expected.success);
        } else {
          deepStrictEqual(
            unwrapStatus(answer),
            typeof expected.replay === "string"
              ? expected.success
              : expected.replay,
            "unexpected replay response",
          );
        }
        deepStrictEqual(
          await read(),
          expected.after,
          "replay changed saved state",
        );
      }
      completed++;
    },
  );
  ok(
    started === 1 && completed === 1,
    "await exactly one complete refusal and recovery",
  );
};

export const testWriteWorkflow = <Input, Fixtures extends unknown[]>(
  subject: Subject<Input>,
  title: string,
  setup: (
    verify: Parameters<Setup<Input>>[0],
    ...fixtures: Fixtures
  ) => Promise<void>,
  ...fixtures: Fixtures
) =>
  test(
    title,
    async () =>
      await verifyWrite(
        subject,
        async (verify) => await setup(verify, ...fixtures),
      ),
  );

export const testPostgresWriteWorkflow = <Input>(
  subject: Subject<Input>,
  title: string,
  setup: (
    verify: Parameters<Setup<Input>>[0],
    databaseUrl: string,
  ) => Promise<void>,
  gate: "STELLA_RUN_POSTGRES_TESTS",
) => {
  if (process.env[gate] !== "true") {
    test.skip(title, () => panic("Postgres test requires the gated runner"));
    return;
  }
  const databaseUrl =
    process.env["DATABASE_URL"] || panic("Missing Postgres test database");
  testWriteWorkflow(
    subject,
    title,
    async (verify) => await setup(verify, databaseUrl),
  );
};
