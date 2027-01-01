// Remove a folder that may still be held with `removeFolder` from
// `@stll/concurrency/remove-folder`. Node's `rm` and `rmSync` try again as
// `maxRetries` and `retryDelay` say; Bun takes both options and tries once, so
// a call that names them reads as patient and is not.
//
// Flagged (`rm` and `rmSync` of `node:fs`, `rm` of `node:fs/promises`):
//   rmSync(folder, { recursive: true, maxRetries: 3 })
//   await rm(folder, { force: true, retryDelay: 200 })
//   fs.promises.rm(folder, { maxRetries: 3 })
//   const options = { maxRetries: 3 }; rmSync(folder, options)
//
// Accepted:
//   await removeFolder(folder)
//   rmSync(folder, { recursive: true, force: true })
//   publish({ maxRetries: 3 })
//
// Boundary: syntactic and local. Options are followed through bindings declared
// once and never reassigned, and through spreads of them; parameters, call
// results, imports and destructured parts are not followed. Names taken from
// the default import or from `fs.promises` (`const { rm } = fs.promises`) are
// not followed either. There is no autofix: `removeFolder` is
// asynchronous and answers with a Result the caller has to read.

import type { Context, Plugin, Variable } from "@oxlint/plugins";

import { guardEnforcesLine } from "../scripts/guard-rollouts.ts";
import {
  type AstNode,
  filenameForContext,
  getPropertyName,
  type ImportedBinding,
  isAstNode,
  isIdentifierReference,
  memberPropertyName,
  resolveImportedExpressionForEnforcement,
  resolveVariable,
  stableInitializer,
  staticStringValue,
  unwrapExpression,
} from "./utils.ts";

const RULE_NAME = "no-rm-retry-options";
const FS_MODULES: ReadonlySet<string> = new Set(["fs", "node:fs"]);
const FS_PROMISES_MODULES: ReadonlySet<string> = new Set([
  "fs/promises",
  "node:fs/promises",
]);
const RETRY_OPTIONS: ReadonlySet<string> = new Set([
  "maxRetries",
  "retryDelay",
]);

const removes = (binding: ImportedBinding | null): boolean =>
  binding !== null &&
  ((FS_MODULES.has(binding.source) &&
    (binding.imported === "rm" || binding.imported === "rmSync")) ||
    (FS_PROMISES_MODULES.has(binding.source) && binding.imported === "rm"));

/**
 * The export a member of `fs` names where the import alone does not say it:
 * through the default import, and through `fs.promises`.
 */
const memberBinding = (
  context: Context,
  value: unknown,
): ImportedBinding | null => {
  const node = unwrapExpression(value);
  const direct = resolveImportedExpressionForEnforcement(context, node);
  if (direct !== null || node?.type !== "MemberExpression") {
    return direct;
  }
  const object = memberBinding(context, node.object);
  const imported = memberPropertyName(node);
  if (object === null || imported === null) {
    return null;
  }
  if (object.imported === "default") {
    return { source: object.source, imported };
  }
  return FS_MODULES.has(object.source) && object.imported === "promises"
    ? { source: "node:fs/promises", imported }
    : null;
};

/** The first retry option an options expression names. */
const retryOption = (
  context: Context,
  value: unknown,
  seen = new Set<Variable>(),
): AstNode | null => {
  const node = unwrapExpression(value);
  if (node === null) {
    return null;
  }
  if (isIdentifierReference(node)) {
    const variable = resolveVariable(context, node);
    if (variable === null || seen.has(variable)) {
      return null;
    }
    seen.add(variable);
    const declarator = variable.defs.at(0)?.node;
    // A destructured name holds a part of its initializer, not the whole.
    return isAstNode(declarator) && isIdentifierReference(declarator.id)
      ? retryOption(context, stableInitializer(variable), seen)
      : null;
  }
  if (node.type !== "ObjectExpression" || !Array.isArray(node.properties)) {
    return null;
  }
  for (const property of node.properties) {
    if (!isAstNode(property)) {
      continue;
    }
    if (property.type === "SpreadElement") {
      const spread = retryOption(context, property.argument, seen);
      if (spread !== null) {
        return spread;
      }
      continue;
    }
    const name =
      property.computed === true
        ? staticStringValue(property.key)
        : getPropertyName(property.key);
    if (name !== null && RETRY_OPTIONS.has(name)) {
      return property;
    }
  }
  return null;
};

export default {
  meta: { name: RULE_NAME },
  rules: {
    [RULE_NAME]: {
      meta: {
        type: "problem",
        messages: {
          ignoredRetry:
            "Bun takes maxRetries and retryDelay on rm and rmSync and tries once. Use removeFolder from @stll/concurrency/remove-folder, which tries again while the folder is held and answers whether it is gone.",
        },
      },
      createOnce(context) {
        return {
          CallExpression(node) {
            if (!removes(memberBinding(context, node.callee))) {
              return;
            }
            const option = retryOption(context, node.arguments.at(1));
            if (option === null) {
              return;
            }
            // First-week rollout: only a call or an option on a line this
            // change touched (scripts/guard-rollouts/no-rm-retry-options.json).
            const enforced = [node, option].some(({ range }) =>
              guardEnforcesLine({
                guard: RULE_NAME,
                file: filenameForContext(context),
                line: context.sourceCode.getLocFromIndex(range[0]).line,
              }),
            );
            if (enforced) {
              context.report({ node, messageId: "ignoredRetry" });
            }
          },
        };
      },
    },
  },
} satisfies Plugin;
