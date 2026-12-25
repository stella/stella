import { Result, TaggedError } from "better-result";

import { loadOnce } from "@stll/concurrency/load-once";

import { resolveDatabasePasswordSecret } from "@/api/db-url";
import { sendSignedAwsRequest } from "@/api/lib/aws/sigv4";
import { isRecord } from "@/api/lib/type-guards";

/**
 * The password of the database login, read again while the process runs.
 *
 * With `DB_PASSWORD_SECRET_ARN` set, every new connection asks here for its
 * password. Bun fails each query that waits for a connection once one login
 * is refused, so a password is handed out only after a login of its own
 * accepted it. Without the setting a client keeps the password in its URL.
 */

/**
 * How long a login's acceptance counts. It bounds the extra logins to one a
 * second for the whole process, whatever the number of new connections.
 */
export const ACCEPTED_PASSWORD_MS = 1000;
/**
 * How long a new connection waits for an accepted password. It ends before
 * the login check's own deadline, which then reports the refusal itself.
 */
export const PASSWORD_WAIT_LIMIT_MS = 8000;
const LOGIN_TIMEOUT_MS = 3000;
const SECRET_READ_INTERVAL_MS = 500;
const SECRET_READ_TIMEOUT_MS = 2000;
const SECRET_MAX_RESPONSE_BYTES = 128 * 1024;

/** The present value first, then the one a change in progress has prepared. */
const SECRET_STAGES = ["AWSCURRENT", "AWSPENDING"] as const;
type SecretStage = (typeof SECRET_STAGES)[number];

/** What one login with a password showed; only a refusal is about the password. */
export type LoginOutcome =
  | { type: "accepted" }
  | { type: "refused"; refusal: unknown }
  | { type: "undecided" };

class DatabaseSecretError extends TaggedError("DatabaseSecretError")<{
  message: string;
  cause?: unknown;
}> {}

/**
 * No password known to this process was accepted within the wait. Its cause is
 * the server's last refusal, so it is graded like any other refused login.
 */
export class DatabasePasswordError extends TaggedError(
  "DatabasePasswordError",
)<{
  message: string;
  cause: unknown;
}> {}

type DatabasePasswordSourceOptions = {
  /** The password the process started with. */
  initial: string;
  /** Undefined when the stage holds no password for this login. */
  readSecret: (
    stage: SecretStage,
    timeoutMs: number,
  ) => Promise<Result<string | undefined, DatabaseSecretError>>;
  logIn: (password: string, timeoutMs: number) => Promise<LoginOutcome>;
  /** A clock that never steps back. */
  now: () => number;
  sleep: (milliseconds: number) => Promise<void>;
};

export type DatabasePasswordSource = () => Promise<string>;

export const createDatabasePasswordSource = ({
  initial,
  readSecret,
  logIn,
  now,
  sleep,
}: DatabasePasswordSourceOptions): DatabasePasswordSource => {
  let known = initial;
  let acceptedAt: number | undefined;

  const readStored = async (remaining: () => number) => {
    const reads = await Promise.all(
      SECRET_STAGES.map(
        async (stage) =>
          await readSecret(
            stage,
            Math.min(SECRET_READ_TIMEOUT_MS, remaining()),
          ),
      ),
    );
    const passwords: string[] = [];
    let failure: DatabaseSecretError | undefined;
    for (const read of reads) {
      if (read.isErr()) {
        failure = read.error;
      } else if (read.value !== undefined) {
        passwords.push(read.value);
      }
    }
    return { passwords, failure };
  };

  const find = async (): Promise<string> => {
    const deadline = now() + PASSWORD_WAIT_LIMIT_MS;
    const remaining = () => Math.max(deadline - now(), 1);
    let isStoreRead = true;
    let refusal: unknown;
    let candidates = new Set([known]);
    const tried = new Set<string>();
    while (now() < deadline) {
      for (const candidate of candidates) {
        if (now() >= deadline) {
          break;
        }
        const outcome = await logIn(
          candidate,
          Math.min(LOGIN_TIMEOUT_MS, remaining()),
        );
        if (outcome.type === "accepted") {
          known = candidate;
          acceptedAt = now();
          return candidate;
        }
        if (outcome.type === "refused") {
          refusal = outcome.refusal;
        } else if (refusal === undefined) {
          // The database did not judge the password, so neither does this.
          return known;
        }
        tried.add(candidate);
      }
      if (now() >= deadline) {
        break;
      }
      const stored = await readStored(remaining);
      isStoreRead = stored.failure === undefined;
      // The known password stays in: a change can be taken back.
      const next = new Set([...stored.passwords, known]);
      candidates = next.difference(tried);
      if (candidates.size === 0) {
        await sleep(Math.min(SECRET_READ_INTERVAL_MS, remaining()));
        tried.clear();
        candidates = next;
      }
    }
    throw new DatabasePasswordError({
      message: isStoreRead
        ? "The database refused every password stored for its login"
        : "The database refused its last known password, and the stored one could not be read",
      cause: refusal,
    });
  };

  // One search at a time; connections that open together share its answer,
  // and the next one after it searches anew.
  const search = loadOnce(find, () => false);

  return async () => {
    if (acceptedAt !== undefined && now() - acceptedAt < ACCEPTED_PASSWORD_MS) {
      return known;
    }
    return await search();
  };
};

type SecretDocument = { username: string; password: string };

const parseSecretDocument = (
  body: ArrayBuffer,
): Result<SecretDocument, DatabaseSecretError> => {
  // The parse error is dropped: its message can quote the document.
  const parsed = Result.try((): unknown => {
    const answer: unknown = JSON.parse(
      new TextDecoder("utf-8", { fatal: true }).decode(body),
    );
    return isRecord(answer) && typeof answer["SecretString"] === "string"
      ? JSON.parse(answer["SecretString"])
      : undefined;
  });
  if (
    parsed.isErr() ||
    !isRecord(parsed.value) ||
    typeof parsed.value["username"] !== "string" ||
    typeof parsed.value["password"] !== "string"
  ) {
    return Result.err(
      new DatabaseSecretError({
        message: "The database secret holds no username and password",
      }),
    );
  }
  const { username, password } = parsed.value;
  return Result.ok({ username, password });
};

type ReadDatabaseSecretOptions = {
  secretArn: string;
  region: string;
  /** A secret of another login is never used. */
  username: string;
  stage: SecretStage;
  timeoutMs: number;
};

const readDatabaseSecret = async (
  { secretArn, region, username, stage, timeoutMs }: ReadDatabaseSecretOptions,
  send: typeof sendSignedAwsRequest = sendSignedAwsRequest,
): Promise<Result<string | undefined, DatabaseSecretError>> => {
  const response = await send({
    method: "POST",
    url: `https://secretsmanager.${region}.amazonaws.com/`,
    region,
    service: "secretsmanager",
    headers: {
      "content-type": "application/x-amz-json-1.1",
      "x-amz-target": "secretsmanager.GetSecretValue",
    },
    body: JSON.stringify({ SecretId: secretArn, VersionStage: stage }),
    maxBytes: SECRET_MAX_RESPONSE_BYTES,
    retry: "none",
    timeoutMs,
  });
  if (response.isErr()) {
    // Between two changes no version carries the pending stage.
    return stage === "AWSPENDING" &&
      response.error.code === "ResourceNotFoundException"
      ? Result.ok(undefined)
      : Result.err(
          new DatabaseSecretError({
            message: "The database secret could not be read",
            cause: response.error,
          }),
        );
  }
  return parseSecretDocument(response.value.body).map((document) =>
    document.username === username ? document.password : undefined,
  );
};

const DEFAULT_PORT = "5432";

type LoginAddress = { server: string; username: string; password: string };

const loginAddress = (databaseUrl: string): LoginAddress => {
  const url = new URL(databaseUrl);
  return {
    // Postgres schemes keep the host as written and name no default port.
    server: `${url.hostname.toLowerCase()}:${url.port || DEFAULT_PORT}`,
    username: decodeURIComponent(url.username),
    password: decodeURIComponent(url.password),
  };
};

export type DatabaseLoginAttempt = {
  url: string;
  password: string;
  timeoutMs: number;
};

type CreateDatabasePasswordsOptions = {
  env?: NodeJS.ProcessEnv;
  logIn: (attempt: DatabaseLoginAttempt) => Promise<LoginOutcome>;
  send?: typeof sendSignedAwsRequest;
};

/**
 * The password source for a client's URL, or undefined when the URL keeps its
 * own password: the setting is absent, or the URL names another login or
 * server than the process's own database settings.
 */
export const createDatabasePasswords = ({
  env,
  logIn,
  send,
}: CreateDatabasePasswordsOptions): ((
  url: string,
) => DatabasePasswordSource | undefined) => {
  const secret = resolveDatabasePasswordSecret(env);
  if (secret === undefined) {
    return () => undefined;
  }
  const { secretArn, region, url } = secret;
  const own = loginAddress(url);
  const source = createDatabasePasswordSource({
    initial: own.password,
    readSecret: async (stage, timeoutMs) =>
      await readDatabaseSecret(
        { secretArn, region, username: own.username, stage, timeoutMs },
        send,
      ),
    logIn: async (password, timeoutMs) =>
      await logIn({ url, password, timeoutMs }),
    now: () => performance.now(),
    sleep: Bun.sleep,
  });
  return (clientUrl) => {
    const { server, username } = loginAddress(clientUrl);
    return server === own.server && username === own.username
      ? source
      : undefined;
  };
};
