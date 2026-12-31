// Wraps a published `@stll/oxlint-plugin` plugin so its diagnostics respect
// `scripts/guard-rollouts/<rollout>.json` during a first-week changed-lines
// rollout, while staying full-scope once the rollout heals to `"full"` or when
// `STELLA_GUARD_SCOPE=all` is set (such as in `scripts/design-lint-baseline.ts`).

import type { Context, Plugin, Rule, VisitorWithHooks } from "@oxlint/plugins";

import type { GuardRollout } from "../guard-rollout-policy.ts";
import { guardEnforcesLine } from "../guard-rollouts.ts";

type ReportDescriptor = Parameters<Context["report"]>[0];

type RuleWithCreateOnce = Rule & {
  createOnce?: (context: Context) => VisitorWithHooks;
};

const lineOfDescriptor = (
  context: Context,
  descriptor: ReportDescriptor,
): number | null => {
  if ("loc" in descriptor) {
    const { loc } = descriptor;
    if ("start" in loc && typeof loc.start.line === "number") {
      return loc.start.line;
    }
    if ("line" in loc && typeof loc.line === "number") {
      return loc.line;
    }
  }
  if ("node" in descriptor) {
    const { node } = descriptor;
    if (Array.isArray(node.range) && typeof node.range[0] === "number") {
      return context.sourceCode.getLocFromIndex(node.range[0]).line;
    }
  }
  return null;
};

export const shouldReportUnderRollout = ({
  rollout,
  file,
  line,
  changedLines,
  rollouts,
}: {
  rollout: string;
  file: string;
  line: number;
  changedLines?: ReadonlyMap<string, ReadonlySet<number>>;
  rollouts?: readonly GuardRollout[];
}): boolean =>
  guardEnforcesLine({
    guard: rollout,
    file,
    line,
    ...(changedLines === undefined ? {} : { changedLines }),
    ...(rollouts === undefined ? {} : { rollouts }),
  });

const wrapContext = (
  context: Context,
  rollout: string,
  changedLines?: ReadonlyMap<string, ReadonlySet<number>>,
): Context => {
  const wrapped: Context = Object.create(context);
  Object.defineProperty(wrapped, "report", {
    configurable: true,
    enumerable: true,
    value: (descriptor: ReportDescriptor) => {
      const line = lineOfDescriptor(context, descriptor);
      if (
        line !== null &&
        !shouldReportUnderRollout({
          rollout,
          file: context.filename,
          line,
          ...(changedLines === undefined ? {} : { changedLines }),
        })
      ) {
        return;
      }
      context.report(descriptor);
    },
  });
  return wrapped;
};

type WithGuardRolloutOptions = {
  plugin: Plugin;
  rollout: string;
  changedLines?: ReadonlyMap<string, ReadonlySet<number>>;
};

export const withGuardRollout = ({
  plugin,
  rollout,
  changedLines,
}: WithGuardRolloutOptions): Plugin => {
  const wrappedRules: Record<string, Rule> = {};
  for (const [name, rawRule] of Object.entries(plugin.rules)) {
    const rule: RuleWithCreateOnce = rawRule;
    const { create, createOnce } = rule;
    const nextRule: RuleWithCreateOnce = { ...rule };
    if (createOnce !== undefined) {
      nextRule.createOnce = (context: Context) =>
        createOnce(wrapContext(context, rollout, changedLines));
    }
    if (create !== undefined) {
      nextRule.create = (context: Context) =>
        create(wrapContext(context, rollout, changedLines));
    }
    wrappedRules[name] = nextRule;
  }
  return {
    ...plugin,
    rules: wrappedRules,
  };
};
