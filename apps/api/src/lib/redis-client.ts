import { panic, Result } from "better-result";
import { type BunRedisRawClient, createBunRedisClient } from "bullmq";
import { RedisClient, type RedisOptions, sleep } from "bun";

import type { ScheduleTimeout } from "@stll/concurrency/schedule-timeout";
import { redisConnectionConfig } from "@stll/redis-config";
import type { ValkeyChannel } from "@stll/redis-config/channels";
import type {
  ValkeyClientMethod,
  ValkeySend,
} from "@stll/redis-config/commands";
import {
  createStorePolicy,
  STORE_POLICY_MESSAGE,
  type StoreClass,
  StoreUnavailableError,
} from "@stll/redis-config/store-policy";

import { envBase } from "@/api/env-base";
import { detached } from "@/api/lib/analytics/capture";
import { runInProcessScope } from "@/api/lib/async-context/context-stores";
import { RedisClientClosedError } from "@/api/lib/errors/tagged-errors";
import { connectionErrorFields } from "@/api/lib/errors/utils";
import { logger } from "@/api/lib/observability/logger";
import { emitAdmissionStorePolicyMetric } from "@/api/lib/observability/request-metrics";
import { withCommandTimeout } from "@/api/lib/rate-limit/redis-command-timeout";
import { redisConnectionOptions } from "@/api/lib/redis-options";

// Re-exported so existing consumers keep one import site for "is this Valkey
// failure expected?" while the predicates themselves stay importable without
// this module's connection machinery.
export {
  isRecoverableRedisPollError,
  isTransientRedisConnectionError,
} from "@/api/lib/redis-error-classification";

/**
 * Every client built here is long-lived, and Bun caps its reconnect ladder at
 * `maxRetries` (default 20, ≈31s of the 50ms→2s capped backoff). A client that
 * exhausts the ladder closes for good and cannot be revived in place, so its
 * holder would keep issuing commands into a socket that will never come back.
 * Reconnect without a cap instead and let the holder own the give-up decision:
 * a broker restart longer than the ladder is an outage to ride out, not a
 * reason to stop trying. Bun's backoff is unchanged, so this adds no load.
 *
 * The value is Bun's u32 ceiling; the option is read as a u32 and
 * `Number.MAX_SAFE_INTEGER` is rejected with `ERR_OUT_OF_RANGE`.
 */
const RECONNECT_ATTEMPT_LIMIT = 4_294_967_295;

/**
 * REDIS_URL is optional in the base environment because an entrypoint that
 * boots with it alone (a migration, a one-off script) may never open a
 * connection. Reaching this without one means a process that does open
 * connections started without a Redis endpoint, so there is nothing to fall
 * back to.
 */
const configuredRedisUrl = (): string =>
  envBase.REDIS_URL ??
  panic(
    "REDIS_URL is not configured, and this process is opening a Redis client.",
  );

/**
 * The connection options a caller may tune. `maxRetries` is not among them:
 * a bounded ladder is what closes a long-lived client for good, so it is set
 * once here rather than left open to a per-call-site override.
 */
export type RedisClientOverrides = Omit<RedisOptions, "maxRetries" | "tls">;

/**
 * The options every client here is constructed with. A named value rather
 * than an inline object literal because Bun's RedisClient does not expose
 * what it was built with, so this is the only place the reconnect policy can
 * be read back and asserted.
 */
export const redisClientOptions = (
  url: string,
  overrides?: RedisClientOverrides,
): RedisOptions => ({
  // `enableOfflineQueue` is deliberately absent, so Bun's default (queue until
  // the connection is up) applies. A fresh client connects on its first
  // command, so disabling the queue here rejects that command outright — a
  // "create then send" caller such as the readiness probe would fail for the
  // length of the handshake it never got to wait for. A caller that wants
  // fail-fast semantics during an outage says so explicitly and bounds its own
  // commands, which is also what keeps the unbounded reconnect ladder above
  // from turning a queue into an outage-long backlog.
  ...overrides,
  ...redisConnectionOptions({ url }),
  maxRetries: RECONNECT_ATTEMPT_LIMIT,
});

/** The channel argument matching a base-class name or list of names. */
type Channels<Names extends string | string[]> = Names extends string
  ? ValkeyChannel
  : ValkeyChannel[];

// `duplicate` is left out of the claim: BullMQ types it `Promise<this>`, which
// no method of a non-final class can satisfy. BullMQ only uses the result as a
// raw client (`_duplicateRaw`), and the clone is built from the options this
// class was constructed with, so the reconnect policy above survives a
// duplicate. Every other member of the contract is still checked here.
class ConfiguredRedisClient
  extends RedisClient
  implements Omit<BunRedisRawClient, "duplicate">
{
  readonly #closeHandlers = new Set<() => void>();
  readonly #connectHandlers = new Set<() => void>();

  // Declared as non-null fields so the class satisfies `BunRedisRawClient`
  // (Bun types both inherited callbacks as nullable). Their own-properties are
  // removed in the constructor before the real callbacks are registered — see
  // there for why the runtime path cannot be a plain field assignment.
  override onclose: (error?: Error) => void = () => undefined;
  override onconnect: () => void = () => undefined;
  readonly url: string;
  readonly #overrides: RedisClientOverrides | undefined;

  constructor(url: string, overrides?: RedisClientOverrides) {
    const config = redisConnectionConfig({ url, settings: envBase }).unwrap(
      "Redis connection configuration must be valid.",
    );
    super(config.url, redisClientOptions(url, overrides));
    this.url = url;
    this.#overrides = overrides;
    // Register one owned dispatcher on each of Bun's native `onconnect` /
    // `onclose` setters, so a pub/sub subscriber can observe reconnects and a
    // holder can observe a client going away for good. Two facts (both
    // verified against a mock RESP3 server) shape this: (1) the callback must
    // be reached through `[[Set]]` so Bun registers it — the class fields
    // above define own data properties that shadow the prototype setters, and
    // a callback stored that way never fires; deleting the own property first
    // makes the setter reachable. (2) Bun's RedisClient is not an EventTarget,
    // so a direct `this.onconnect = …` is the only real option, but the
    // prefer-add-event-listener lint rule bans that syntax — `Reflect.set`
    // performs the same `[[Set]]` without the banned member-assignment form.
    //
    // The shadow matters beyond this class: BullMQ's Bun adapter assigns
    // `raw.onclose` to drive its own reconnect scheduling, and an own data
    // property left in place would swallow that assignment silently.
    Reflect.deleteProperty(this, "onconnect");
    Reflect.set(this, "onconnect", () => {
      for (const handler of this.#connectHandlers) {
        handler();
      }
    });
    Reflect.deleteProperty(this, "onclose");
    Reflect.set(this, "onclose", () => {
      for (const handler of this.#closeHandlers) {
        handler();
      }
    });
  }

  /**
   * Register `handler` to run when this client's connection closes, whether
   * from an explicit `close()` or from Bun giving up on the socket. A closed
   * Bun client cannot be reopened, so a holder that wants to keep working past
   * one has to build a replacement (see `createLazyRedisClient`). Returns a
   * disposer that removes the handler.
   */
  onClose(handler: () => void): () => void {
    this.#closeHandlers.add(handler);
    return () => {
      this.#closeHandlers.delete(handler);
    };
  }

  /**
   * Register `handler` to run on every (re)connection of this client,
   * including reconnects after a transient drop. Bun's RedisClient auto-
   * reconnects but does NOT re-issue SUBSCRIBE, so a pub/sub subscriber must
   * observe reconnects to re-establish its subscription (see sse.ts). Register
   * after the initial subscribe so the handler sees only genuine reconnects.
   * Returns a disposer that removes the handler.
   */
  onReconnect(handler: () => void): () => void {
    this.#connectHandlers.add(handler);
    return () => {
      this.#connectHandlers.delete(handler);
    };
  }

  // A clone is this class, built from the same arguments, so it keeps the
  // reconnect policy and the restricted surface. The classified client's
  // proxy hands out a classified clone instead (see below).
  override async duplicate(): Promise<ConfiguredRedisClient> {
    return await Promise.resolve(
      new ConfiguredRedisClient(this.url, this.#overrides),
    );
  }

  // Pub/sub takes only channels built from the channel registry, so every
  // channel this client reaches is one the Valkey ACL manifest grants. Each
  // override is one generic signature that the base class overloads still
  // accept: `Channels` ties a single name to a channel and a list to a list.
  override async publish(
    channel: ValkeyChannel,
    message: string,
  ): Promise<number> {
    return await super.publish(channel, message);
  }

  override async subscribe<Names extends string | string[]>(
    names: Names & Channels<Names>,
    listener: RedisClient.StringPubSubListener,
  ): Promise<number> {
    const channels: ValkeyChannel | ValkeyChannel[] = names;
    return Array.isArray(channels)
      ? await super.subscribe(channels, listener)
      : await super.subscribe(channels, listener);
  }

  // A listener goes with one channel only: Bun unsubscribes a list whole, so
  // a listener beside a list would silence the channel's other listeners.
  override async unsubscribe<Names extends string | string[]>(
    names?: Names & Channels<Names>,
    listener?: Names extends string ? RedisClient.StringPubSubListener : never,
  ): Promise<void> {
    const channels: ValkeyChannel | ValkeyChannel[] | undefined = names;
    if (channels === undefined) {
      await super.unsubscribe();
      return;
    }
    if (Array.isArray(channels)) {
      await super.unsubscribe(channels);
      return;
    }
    await (listener === undefined
      ? super.unsubscribe(channels)
      : super.unsubscribe(channels, listener));
  }
}

// The members of Bun's client that send no command of their own.
type ClientLifecycle =
  | "bufferedAmount"
  | "close"
  | "connect"
  | "connected"
  | "duplicate"
  | "onclose"
  | "onconnect"
  | "send";

/**
 * The client coordination code holds. Bun's command methods are left out but
 * for the pub/sub methods `@stll/redis-config/commands` lists as direct, which
 * take only registry channels (see above); Bun's `eval` would take unbuilt
 * keys. Every other command goes through `send`, which takes the commands
 * `@stll/redis-config/commands` lists, each with built keys and registry
 * channels in its key and channel positions, and a duplicate is the same
 * restricted client. BullMQ keeps the full client through
 * `createBullMqConnection`, since it owns its own keys.
 */
export type ValkeyClient = Omit<
  ConfiguredRedisClient,
  | Exclude<
      keyof RedisClient,
      ClientLifecycle | Exclude<ValkeyClientMethod, "eval">
    >
  | "duplicate"
  | "send"
> & {
  send: ValkeySend;
  duplicate: () => Promise<ValkeyClient>;
};

type ClassifiedRedisClientOptions = {
  storeClass: StoreClass;
  overrides?: RedisClientOverrides | undefined;
};

const createClassifiedRedisClient = (
  url: string,
  { storeClass, overrides }: ClassifiedRedisClientOptions,
): ConfiguredRedisClient => {
  const raw = new ConfiguredRedisClient(url, overrides);
  const policy = createStorePolicy({
    storeClass,
    connection: {
      open: async () => {
        if (!raw.connected) {
          await raw.connect();
        }
      },
      isOpen: () => raw.connected,
      reopenInBackground: (reopen) => {
        runInProcessScope(() => {
          detached(reopen, "redis.coordination-store-reopen");
        });
      },
    },
    inspect: async () => {
      const reply: unknown = await raw.send("INFO", ["memory"]);
      return reply;
    },
    observe: (observation) => {
      emitAdmissionStorePolicyMetric(observation.status === "refused");
      switch (observation.status) {
        case "allowed":
          return;
        case "refused":
          logger.error("coordination_store.eviction_policy_refused", {
            "operator.action": STORE_POLICY_MESSAGE,
            "store.eviction_policy": observation.policy,
            storeClass,
          });
          return;
        case "unknown":
          logger.warn("coordination_store.eviction_policy_unknown", {
            "operator.action":
              "The store did not answer INFO memory; the next inspection reads the policy again.",
            "store.policy_unknown_reason": observation.reason,
            storeClass,
          });
          return;
        case "unreadable":
          logger.error("coordination_store.eviction_policy_unreadable", {
            "operator.action":
              "INFO memory answered in a form this release cannot read; fix the reply reader.",
            "store.policy_unreadable_reason": observation.reason,
            storeClass,
          });
          return;
        default:
          observation satisfies never;
          panic("Unhandled coordination store policy observation");
      }
    },
  });
  raw.onReconnect(policy.invalidate);
  // Bind native methods to the raw object: Bun's native receiver and this
  // class's private callback sets cannot be accessed through a Proxy receiver.
  // All command methods, including future Bun methods, cross the policy gate.
  return new Proxy(raw, {
    set: (target, key, value: unknown) => {
      if (key === "onconnect" && typeof value === "function") {
        return Reflect.set(
          target,
          key,
          () => {
            policy.invalidate();
            Reflect.apply(value, target, []);
          },
          target,
        );
      }
      return Reflect.set(target, key, value, target);
    },
    get: (target, key) => {
      if (key === "duplicate") {
        return async () =>
          await Promise.resolve(
            createClassifiedRedisClient(url, { storeClass, overrides }),
          );
      }
      const value: unknown = Reflect.get(target, key, target);
      if (typeof value !== "function") {
        return value;
      }
      if (
        key === "close" ||
        key === "onClose" ||
        key === "onReconnect" ||
        key === "onconnect" ||
        key === "onclose" ||
        key === "constructor"
      ) {
        const bound: unknown = value.bind(target);
        return bound;
      }
      return async (...args: unknown[]) => {
        if (key === "connect") {
          await target.connect();
          await policy.assertAllowed();
          return undefined;
        }
        await policy.assertAllowed();
        const result: unknown = Reflect.apply(value, target, args);
        return await result;
      };
    },
  });
};

export const createRedisClient = (
  options: ClassifiedRedisClientOptions,
): ValkeyClient => createClassifiedRedisClient(configuredRedisUrl(), options);

// On a Railway cold start the API container can win the race against its
// own Redis/Valkey service, so the very first connection attempt hits
// ECONNREFUSED/ENOTFOUND before Redis is accepting connections. BullMQ's
// RedisConnection calls `client.connect()` once (see `waitUntilReady` for
// the initial "wait" status) and rejects loudly through `worker.on("error")`
// on the first failure, with no retry of its own for that initial attempt.
// Retry a handful of times with a short capped backoff so that expected,
// self-recovering cold-start blips log at warn instead of paging as an
// error; the last attempt is left unguarded so a persistent outage still
// reaches BullMQ's own (unchanged) error handling loudly.
const COLD_START_CONNECT_RETRY_DELAYS_MS = [200, 500, 1000, 2000];

type ColdStartRetryOptions = {
  sleep?: (delayMs: number) => Promise<void>;
};

export const connectWithColdStartRetries = async (
  connectOnce: () => Promise<void>,
  { sleep: wait = sleep }: ColdStartRetryOptions = {},
): Promise<void> => {
  for (const delayMs of COLD_START_CONNECT_RETRY_DELAYS_MS) {
    // catch returns the raw cause unchanged so the warning below reports the
    // original error identity (code, syscall, class).
    const result = await Result.tryPromise({
      try: connectOnce,
      catch: (cause: unknown) => cause,
    });
    if (result.isOk()) {
      return;
    }
    if (
      StoreUnavailableError.is(result.error) ||
      RedisClientClosedError.is(result.error)
    ) {
      await Promise.reject(result.error);
    }
    logger.warn(
      "redis.cold_start_reconnect",
      connectionErrorFields(result.error),
    );
    await wait(delayMs);
  }
  // One attempt per delay, then a final unguarded one: its rejection is the
  // caller's, with the original error identity intact for whichever
  // consumer's `worker.on("error")` handler logs the outage.
  await connectOnce();
};

/** The capabilities a lazily connected client has to expose. */
type ManagedRedisClient = {
  close: () => void;
  connect: () => Promise<void>;
  onClose: (handler: () => void) => () => void;
};

type LazyRedisClientOptions = ColdStartRetryOptions & {
  connectPolicy?: "cold-start" | "once";
  connectTimeout?: {
    timeoutMs: number;
    scheduleTimeout?: ScheduleTimeout;
  };
};

export const REDIS_CLIENT_CONNECT_TIMEOUT_LABEL = "Redis client connect";

/** A connect deadline belongs to one invocation, not the whole retry ladder. */
const connectManagedClient = async (
  client: ManagedRedisClient,
  timeout: LazyRedisClientOptions["connectTimeout"],
): Promise<void> => {
  const command = client.connect();
  if (timeout === undefined) {
    await command;
    return;
  }
  await withCommandTimeout({
    command,
    commandTimeoutMs: timeout.timeoutMs,
    label: REDIS_CLIENT_CONNECT_TIMEOUT_LABEL,
    ...(timeout.scheduleTimeout === undefined
      ? {}
      : { scheduleTimeout: timeout.scheduleTimeout }),
  });
};

type LazyRedisClient<Client> = {
  close: () => void;
  ready: () => Promise<Client>;
};

/** One client, and the readiness of the connect attempt that built it. */
type ClientAttempt<Client> = {
  ready: Promise<Client>;
  closed: Promise<never>;
  isOpen: () => boolean;
  dispose: () => void;
};

/**
 * A client that owns its own readiness. It is reachable only through
 * `ready()`, which builds it on first use and connects it before handing
 * it out, so no caller can issue a
 * command on a client that is still connecting. That matters for clients
 * built with the offline queue disabled, where such a command rejects
 * immediately instead of waiting for the socket.
 *
 * The default cold-start policy retains the retry ladder above; bounded
 * fail-fast callers can select one connect attempt and an explicit deadline.
 * Bun's per-connection timeout does not bound its reconnect ladder; the
 * optional deadline bounds the actual connect promise owned by this attempt.
 * The connect runs once per client while it succeeds, and a failed attempt is
 * discarded so the next caller builds and connects a fresh client rather than
 * inheriting a cached rejection. The attempt is also discarded when the
 * connection closes, whether from `close()` or from Bun ending the socket: a
 * closed Bun client cannot be reopened, so keeping it would make every later
 * `ready()` hand out a dead socket. That is what lets the holder outlive a
 * broker restart longer than the client's own reconnect ladder.
 *
 * A `close()` while a connect is still climbing rejects the callers waiting on
 * it, rather than handing them the client it was connecting.
 */
export const createLazyRedisClient = <Client extends ManagedRedisClient>(
  createClient: () => Client,
  options: LazyRedisClientOptions = {},
): LazyRedisClient<Client> => {
  let current: ClientAttempt<Client> | null = null;

  const startAttempt = (): ClientAttempt<Client> => {
    const client = createClient();
    const abandoned = Promise.withResolvers<never>();
    let open = true;
    const invalidate = () => {
      if (!open) {
        return false;
      }
      open = false;
      abandoned.reject(
        new RedisClientClosedError({
          message: "Redis client closed while connecting",
        }),
      );
      return true;
    };
    const isOpen = () => open;
    const connect = async () => {
      if (!isOpen()) {
        await abandoned.promise;
      }
      const connecting = connectManagedClient(client, options.connectTimeout);
      const outcome = await Result.tryPromise({
        try: async () => await connecting,
        catch: (cause: unknown) => cause,
      });
      if (!isOpen()) {
        await abandoned.promise;
      }
      if (Result.isError(outcome)) {
        await connecting;
      }
    };
    // Install the attempt and its close listener before a client can close
    // synchronously from connect(). The holder remains the readiness owner.
    const connected = Promise.resolve().then(async () => {
      if (options.connectPolicy === "once") {
        await connect();
      } else {
        await connectWithColdStartRetries(connect, options);
      }
      return client;
    });
    const attempt: ClientAttempt<Client> = {
      ready: Promise.race([connected, abandoned.promise]),
      closed: abandoned.promise,
      isOpen,
      dispose: () => {
        if (invalidate()) {
          client.close();
        }
      },
    };
    client.onClose(() => {
      invalidate();
      if (current === attempt) {
        current = null;
      }
    });
    return attempt;
  };

  return {
    close: () => {
      const closing = current;
      current = null;
      if (closing === null) {
        return;
      }
      closing.dispose();
    },
    ready: async () => {
      current ??= startAttempt();
      const attempt = current;
      const outcome = await Result.tryPromise({
        try: async () => await attempt.ready,
        catch: (cause: unknown) => cause,
      });
      if (Result.isOk(outcome)) {
        return attempt.isOpen() ? outcome.value : await attempt.closed;
      }
      // A failure is not memoized: the next caller builds and connects a
      // fresh client instead of inheriting this one's rejection. Re-awaiting
      // the settled attempt hands this caller the original failure unchanged.
      if (current === attempt) {
        current = null;
      }
      attempt.dispose();
      return await attempt.ready;
    },
  };
};

const withColdStartConnectRetries = (
  connection: ReturnType<typeof createBunRedisClient>,
): ReturnType<typeof createBunRedisClient> => {
  const connectOnce = connection.connect.bind(connection);
  connection.connect = async () => {
    await connectWithColdStartRetries(connectOnce);
  };
  return connection;
};

/**
 * Build a BullMQ connection wrapped around a freshly-constructed Bun
 * RedisClient. BullMQ's adapter assigns onconnect/onclose on the raw
 * client, so a wrapped connection must own its raw client — never share
 * one with code that uses the client directly.
 *
 * Queue keys deliberately keep BullMQ's default `bull:` prefix, which carries
 * no hashtag and is therefore not cluster-legal. Every other key goes through
 * `@stll/redis-config/keys` and already is (see `/conventions-scale`); the
 * prefix is the one documented exception, because a queue's keys ARE its jobs.
 * Changing the prefix mid-flight does not migrate them: the workers would
 * start reading an empty namespace and every queued, delayed, and retrying job
 * under the old prefix would be stranded with nothing to replay it. Deploying
 * the change now would therefore lose work silently, which no key-naming
 * improvement is worth.
 *
 * The prefix flips at the cluster migration itself, as part of that cutover:
 * stop producers, let every queue drain to empty (`getJobCounts` at zero for
 * waiting/active/delayed/paused across all queues), then deploy the connection
 * change with `prefix: "{stella}"` set here, together with the queues' ACL
 * grants in `bullmq-queue-identities.ts`. Until that cutover, do not
 * introduce a prefix, and do not add unhashtagged keys anywhere else.
 */
export const createBullMqConnection = ({
  storeClass,
  overrides,
}: ClassifiedRedisClientOptions & {
  storeClass: "durable-coordination";
}): ReturnType<typeof createBunRedisClient> => {
  // BullMQ's adapter owns command buffering across a reconnect (it schedules
  // its own and replays what it holds), so the connection states the offline
  // queue it needs rather than inheriting whatever the factory leaves unset. A
  // queue that wants its enqueues to fail fast still says so through
  // `overrides`.
  const raw = createClassifiedRedisClient(configuredRedisUrl(), {
    storeClass,
    overrides: { enableOfflineQueue: true, ...overrides },
  });
  const connection = createBunRedisClient(raw, {
    // Railway's Redis proxy can trigger Bun's eager adapter read path before
    // BullMQ has completed its own readiness flow. Let BullMQ connect lazily.
    lazyConnect: true,
  });
  return withColdStartConnectRetries(connection);
};
