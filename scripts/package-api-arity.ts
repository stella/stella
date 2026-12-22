import { panic } from "better-result";
import {
  type Checker,
  ElementFlags,
  isTupleType,
  isUnionType,
  type Signature,
  SignatureKind,
  type Type,
} from "tsrs/async";

import { hasTypeScriptFlag } from "./package-api-compatibility";
import type { createSignatureInputComparison } from "./package-api-signature-comparison";

const restMaximum = async (checker: Checker, type: Type): Promise<number> => {
  // A tuple rest can be finite, including one reached through a generic
  // constraint. Array rests and variadic arrays accept arbitrarily many args.
  const constraint = await checker.getBaseConstraintOfType(type);
  if (constraint !== undefined && constraint !== type) {
    return restMaximum(checker, constraint);
  }
  if (isUnionType(type)) {
    const counts = await Promise.all(
      (await type.getTypes()).map(async (member) =>
        restMaximum(checker, member),
      ),
    );
    let max = -Infinity;
    for (const count of counts) {
      max = Math.max(max, count);
    }
    return max;
  }
  if (!isTupleType(type)) {
    return Infinity;
  }
  const arguments_ = await checker.getTypeArguments(type);
  const target = await type.getTarget();
  let count = 0;
  for (const [index, flag] of target.elementFlags.entries()) {
    if (hasTypeScriptFlag(flag, ElementFlags.Rest)) {
      return Infinity;
    }
    if (!hasTypeScriptFlag(flag, ElementFlags.Variadic)) {
      count += 1;
      continue;
    }
    const argument =
      arguments_[index] ?? panic("Missing variadic tuple argument");
    count += await restMaximum(checker, argument);
  }
  return count;
};

const maximumArguments = async (
  checker: Checker,
  signature: Signature,
): Promise<number> => {
  const parameters = await signature.getParameters();
  if (!signature.hasRestParameter) {
    return parameters.length;
  }
  const rest = parameters.at(-1) ?? panic("Missing API rest parameter");
  return (
    parameters.length -
    1 +
    (await restMaximum(checker, await checker.getTypeOfSymbol(rest)))
  );
};

type ArityComparisonOptions = {
  checker: Checker;
  accepts: ReturnType<typeof createSignatureInputComparison>;
};

/** Accepted argument counts supplement TypeScript's callback assignability. */
export const createCallArityComparison =
  ({ checker, accepts }: ArityComparisonOptions) =>
  async (oldType: Type, nextType: Type, label: string): Promise<string[]> => {
    const problems: string[] = [];
    for (const [kind, prefix] of [
      [SignatureKind.Call, ""],
      [SignatureKind.Construct, "new "],
    ] as const) {
      const next = await checker.getSignaturesOfType(nextType, kind);
      const nextMaximums = await Promise.all(
        next.map(async (signature) => maximumArguments(checker, signature)),
      );
      for (const old of await checker.getSignaturesOfType(oldType, kind)) {
        const maximum = await maximumArguments(checker, old);
        const candidates = next.filter(
          (_signature, index) => (nextMaximums[index] ?? 0) >= maximum,
        );
        // Existing assignability already proves a type-compatible match when
        // every new signature also accepts the old argument counts.
        if (candidates.length === next.length && candidates.length > 0) {
          continue;
        }
        let matched = false;
        for (const candidate of candidates) {
          if (await accepts(old, candidate)) {
            matched = true;
            break;
          }
        }
        if (!matched) {
          problems.push(
            `${prefix}${label}: removed accepted argument count from a call signature`,
          );
        }
      }
    }
    return problems;
  };
