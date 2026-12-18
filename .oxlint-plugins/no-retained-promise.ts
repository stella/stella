// Keep a promise from outliving the call that made it, on the public read path.
//
// A promise kept in module or closure state (a cache entry, an in-flight map,
// a memo) is awaited by later calls, which then answer with whatever another
// caller's deadline, cancellation or failure made of it. A cache keeps the
// settled value instead; a caller that misses reads under its own deadline.
//
// Flagged, wherever the type is written down:
//   const flights = new Map<string, Promise<Answer>>();
//   let warmUp: Promise<void> | undefined;            // module scope
//   type Entry = { expiresAt: number; load: Promise<Answer> };
//   type Pending = { [key: string]: Promise<Answer> };
//   class Cache { pending: Promise<Answer> | null = null; }
// and where it is not, read from the same file:
//   type Load = Promise<Answer>; const loads = new Map<string, Load>();
//   const flights = new Map(); flights.set(key, fetchAnswer(key));
//   const make = () => { let p: Promise<Answer> | undefined;
//     return async () => await (p ??= fetchAnswer()); };
//
// Not flagged: a promise in a function's parameter or return type, or inside
// a function type, which lives no longer than the call. A promise reached
// only through types from another file, or through a generic wrapper, needs
// type information this syntactic rule does not have.
//
// Enforced in the modules `PUBLIC_READ_PATH_MODULES` names
// (retained-promise-sites.ts); everywhere else the `retained-promise` ratchet
// metric holds the count, which only shrinks.

import { eslintCompatPlugin } from "@oxlint/plugins";

import {
  isPublicReadPathModule,
  retainsPromise,
} from "./retained-promise-sites.ts";
import { type AstNode, isAstNode, repoRelativeFilename } from "./utils.ts";

const RULE_NAME = "no-retained-promise";

/** The rule's own fixture, judged as a public read path module. */
const FIXTURE = ".oxlint-plugins/__fixtures__/no-retained-promise.fixture.ts";

const ancestorsOf = (node: AstNode): AstNode[] => {
  const ancestors: AstNode[] = [];
  let parent = node.parent;
  while (isAstNode(parent)) {
    ancestors.push(parent);
    parent = parent.parent;
  }
  return ancestors.toReversed();
};

export default eslintCompatPlugin({
  meta: { name: RULE_NAME },
  rules: {
    [RULE_NAME]: {
      meta: {
        type: "problem",
        messages: {
          retainedPromise:
            "A promise kept beyond the call that made it is awaited by later " +
            "calls under the first caller's deadline and failure. Keep the " +
            "settled value; a caller that misses reads under its own deadline.",
        },
      },
      createOnce(context) {
        const check = (node: unknown): void => {
          if (isAstNode(node) && retainsPromise(node, ancestorsOf(node))) {
            context.report({ node, messageId: "retainedPromise" });
          }
        };
        return {
          before() {
            const file = repoRelativeFilename(context);
            return file === FIXTURE || isPublicReadPathModule(file);
          },
          TSPropertySignature: check,
          TSIndexSignature: check,
          PropertyDefinition: check,
          NewExpression: check,
          VariableDeclarator: check,
        };
      },
    },
  },
});
