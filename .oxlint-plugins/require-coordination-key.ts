// Keep Valkey key and channel positions on the shared builders.
//
// `@stll/redis-config/keys` is what makes a key cluster-legal: it puts a
// `{hashtag}` on the colocation unit so a multi-key command or Lua script
// lands on one slot, it forces each scope to declare an expiry, and its
// registry names the Valkey identities granted each scope. A hand-written key
// bypasses all three, and the failure only shows up on a cluster or under the
// ACL, long after review. `@stll/redis-config/channels` does the same for
// pub/sub channels. So a string literal, a template literal or a string
// concatenation may not appear in the key or channel position of a command.
//
// Scope: raw commands, `client.send("<COMMAND>", [...])` and
// `client.sendCommand(...)` in the same shape, which is how every Lua script
// and multi-key command in this codebase is issued, and script calls in the
// `client.eval(script, numkeys, ...keys)` form. The API client's typed
// methods are covered by its type instead: `ValkeyClient` drops Bun's key
// commands except `get`, `set` and `del`, which take a `CoordinationKey`,
// and its `publish` and `subscribe` take a `ValkeyChannel`.

import { eslintCompatPlugin } from "@oxlint/plugins";

import type { AstNode } from "./utils.ts";
import { filenameForContext, isAstNode, isStringLiteral } from "./utils.ts";

// Commands whose first argument is a key, and nothing after it is.
const SINGLE_KEY_COMMANDS = new Set([
  "DECR",
  "DECRBY",
  "EXPIRE",
  "EXPIREAT",
  "GET",
  "GETDEL",
  "GETEX",
  "HDEL",
  "HGET",
  "HGETALL",
  "HINCRBY",
  "HSET",
  "INCR",
  "INCRBY",
  "LPUSH",
  "LRANGE",
  "PERSIST",
  "PEXPIRE",
  "PTTL",
  "RPUSH",
  "SADD",
  "SCARD",
  "SET",
  "SETEX",
  "SETNX",
  "SISMEMBER",
  "SMEMBERS",
  "SREM",
  "TTL",
  "ZADD",
  "ZRANGE",
  "ZREM",
]);

// Commands taking a variadic key list, so every argument is a key.
const KEY_LIST_COMMANDS = new Set([
  "DEL",
  "EXISTS",
  "MGET",
  "TOUCH",
  "UNLINK",
  "WATCH",
]);

// Scripting: [script, numkeys, ...keys, ...argv].
const SCRIPT_COMMANDS = new Set([
  "EVAL",
  "EVALSHA",
  "EVALSHA_RO",
  "EVAL_RO",
  "FCALL",
  "FCALL_RO",
]);
// Script calls through a client method, arguments in the same order.
const SCRIPT_METHODS = new Set(["eval", "evalsha", "evalsha_ro", "eval_ro"]);
const RAW_COMMAND_METHODS = new Set(["send", "sendCommand"]);

// Pub/sub: a publish names one channel first; a (un)subscribe names only
// channels.
const PUBLISH_COMMANDS = new Set(["PUBLISH", "SPUBLISH"]);
const CHANNEL_LIST_COMMANDS = new Set([
  "PSUBSCRIBE",
  "PUNSUBSCRIBE",
  "SSUBSCRIBE",
  "SUBSCRIBE",
  "SUNSUBSCRIBE",
  "UNSUBSCRIBE",
]);
const SCRIPT_NUMKEYS_INDEX = 1;
const SCRIPT_FIRST_KEY_INDEX = 2;

const KEY_BUILDER_MODULE = "packages/redis-config/src/keys.ts";

const commandName = (node: unknown): string | null =>
  isStringLiteral(node) ? node.value.toUpperCase() : null;

const isTemplateLiteral = (
  node: unknown,
): node is AstNode & { type: "TemplateLiteral" } =>
  isAstNode(node) && node.type === "TemplateLiteral";

// A string spelled at the call site: a literal, a template, or a `+` chain
// with either in it.
const isSpelledString = (node: unknown): node is AstNode => {
  if (isStringLiteral(node) || isTemplateLiteral(node)) {
    return true;
  }
  if (!isAstNode(node) || node.type !== "BinaryExpression") {
    return false;
  }
  const { left, operator, right } = node;
  return operator === "+" && (isSpelledString(left) || isSpelledString(right));
};

// A script's numkeys as spelled, or 1 when it is opaque: only a canonical
// nonnegative integer can establish a zero-key call.
const declaredKeyCount = (node: unknown): number => {
  const spelled =
    isStringLiteral(node) && /^(?:0|[1-9]\d*)$/u.test(node.value)
      ? Number(node.value)
      : isAstNode(node) &&
          node.type === "Literal" &&
          typeof node.value === "number"
        ? node.value
        : 1;
  return Number.isSafeInteger(spelled) && spelled >= 0 ? spelled : 1;
};

// How many leading elements of the argument array are keys. Returns 0 for a
// command this rule does not police.
const keyArgumentCount = (command: string, argumentCount: number): number => {
  if (SINGLE_KEY_COMMANDS.has(command)) {
    return Math.min(1, argumentCount);
  }
  if (KEY_LIST_COMMANDS.has(command)) {
    return argumentCount;
  }
  return 0;
};

export default eslintCompatPlugin({
  meta: { name: "require-coordination-key" },
  rules: {
    "require-coordination-key": {
      meta: {
        type: "problem",
        messages: {
          literalChannel:
            "Build Valkey channels with valkeyChannel() or memberChannel() from '@stll/redis-config/channels' instead of a literal. " +
            "The channel registry names the identities the ACL grants each channel.",
          literalKey:
            "Build Valkey keys with coordinationKey() from '@stll/redis-config/keys' instead of a literal. " +
            "The builder places the {hashtag} that keeps a multi-key command on one cluster slot and forces the scope to declare an expiry.",
        },
        schema: [],
      },
      createOnce(context) {
        const report = (
          elements: readonly unknown[],
          from: number,
          count: number,
          messageId: "literalChannel" | "literalKey",
        ): void => {
          for (const element of elements.slice(from, from + count)) {
            if (isSpelledString(element)) {
              context.report({ node: element, messageId });
            }
          }
        };

        const reportRawCommand = (
          elements: readonly unknown[],
          command: string,
        ) => {
          if (SCRIPT_COMMANDS.has(command)) {
            report(
              elements,
              SCRIPT_FIRST_KEY_INDEX,
              declaredKeyCount(elements[SCRIPT_NUMKEYS_INDEX]),
              "literalKey",
            );
            return;
          }
          if (PUBLISH_COMMANDS.has(command)) {
            report(elements, 0, 1, "literalChannel");
            return;
          }
          if (CHANNEL_LIST_COMMANDS.has(command)) {
            report(elements, 0, elements.length, "literalChannel");
            return;
          }
          report(
            elements,
            0,
            keyArgumentCount(command, elements.length),
            "literalKey",
          );
        };

        return {
          before() {
            return !filenameForContext(context).endsWith(KEY_BUILDER_MODULE);
          },
          CallExpression(node) {
            const callee = node.callee;
            if (callee.type !== "MemberExpression" || callee.computed) {
              return;
            }
            const method = callee.property.name;
            if (SCRIPT_METHODS.has(method)) {
              report(
                node.arguments,
                SCRIPT_FIRST_KEY_INDEX,
                declaredKeyCount(node.arguments[SCRIPT_NUMKEYS_INDEX]),
                "literalKey",
              );
              return;
            }
            if (!RAW_COMMAND_METHODS.has(method)) {
              return;
            }
            const [commandNode, argumentsNode] = node.arguments;
            const command = commandName(commandNode);
            if (command === null || argumentsNode?.type !== "ArrayExpression") {
              return;
            }
            reportRawCommand(argumentsNode.elements, command);
          },
        };
      },
    },
  },
});
