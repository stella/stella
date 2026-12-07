import { Result, TaggedError } from "better-result";
import * as v from "valibot";

export const redisSettingsSchema = v.object({
  REDIS_CONNECTION_ENFORCED: v.optional(
    v.pipe(v.string(), v.parseBoolean()),
    "false",
  ),
  REDIS_USERNAME: v.optional(v.pipe(v.string(), v.minLength(1))),
  REDIS_PASSWORD: v.optional(v.pipe(v.string(), v.minLength(1))),
  REDIS_TLS_CA_PEM: v.optional(v.pipe(v.string(), v.minLength(1))),
  REDIS_TLS_SERVER_NAME: v.optional(v.pipe(v.string(), v.minLength(1))),
  /**
   * Whether a `rediss://` connection verifies the server's certificate chain.
   * On by default. Set to false only where the endpoint presents a
   * certificate no trust anchor can validate (a self-signed certificate bound
   * to a private address, say) and the network itself is the boundary.
   * Ignored when REDIS_CONNECTION_ENFORCED is on: that mode always verifies
   * against the pinned CA and server name.
   */
  REDIS_TLS_REJECT_UNAUTHORIZED: v.optional(
    v.pipe(v.string(), v.parseBoolean()),
    "true",
  ),
});

export type RedisConnectionSettings = Partial<
  v.InferOutput<typeof redisSettingsSchema>
>;

export class RedisConfigurationError extends TaggedError(
  "RedisConfigurationError",
)<{
  message: string;
}> {}

/** TLS options of the enforced mode: the pinned CA and server name, verified. */
export type RedisEnforcedTls = {
  ca: string;
  serverName: string;
  rejectUnauthorized: true;
};

type RedisConnectionConfigOptions = {
  url: string;
  settings?: RedisConnectionSettings;
};

export const redisConnectionConfig = ({
  url,
  settings = {},
}: RedisConnectionConfigOptions) =>
  Result.gen(function* () {
    const { parsed, username, password } = yield* Result.try({
      try: () => {
        const connectionUrl = new URL(url);
        return {
          parsed: connectionUrl,
          username:
            settings.REDIS_USERNAME ??
            decodeURIComponent(connectionUrl.username),
          password:
            settings.REDIS_PASSWORD ??
            decodeURIComponent(connectionUrl.password),
        };
      },
      catch: () =>
        new RedisConfigurationError({
          message: "Redis connection URL must be valid.",
        }),
    });
    if (settings.REDIS_USERNAME !== undefined) {
      parsed.username = settings.REDIS_USERNAME;
    }
    if (settings.REDIS_PASSWORD !== undefined) {
      parsed.password = settings.REDIS_PASSWORD;
    }

    if (!settings.REDIS_CONNECTION_ENFORCED) {
      return Result.ok({
        mode: "configured" as const,
        url: parsed.toString(),
        tls:
          parsed.protocol === "rediss:"
            ? {
                rejectUnauthorized:
                  settings.REDIS_TLS_REJECT_UNAUTHORIZED ?? true,
              }
            : undefined,
      });
    }
    if (parsed.protocol !== "rediss:") {
      return Result.err(
        new RedisConfigurationError({
          message: "Redis connection requires a TLS URL.",
        }),
      );
    }
    if (username.trim() === "" || username === "default" || password === "") {
      return Result.err(
        new RedisConfigurationError({
          message: "Redis connection requires service credentials.",
        }),
      );
    }
    const ca = settings.REDIS_TLS_CA_PEM;
    const serverName = settings.REDIS_TLS_SERVER_NAME;
    if (
      ca === undefined ||
      ca.trim() === "" ||
      serverName === undefined ||
      serverName.trim() === ""
    ) {
      return Result.err(
        new RedisConfigurationError({
          message: "Redis connection requires CA and server name settings.",
        }),
      );
    }
    const tls: RedisEnforcedTls = { ca, serverName, rejectUnauthorized: true };
    return Result.ok({
      mode: "enforced" as const,
      url: parsed.toString(),
      tls,
    });
  });
