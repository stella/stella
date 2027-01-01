import type {
  Context,
  CreateOnceRule,
  Diagnostic,
  FixFn,
  Plugin,
  Visitor,
} from "@oxlint/plugins";
import { panic } from "better-result";
import { appendFileSync } from "node:fs";

const reportStart = (context: Context, { loc, node }: Diagnostic) => {
  if (loc) {
    return "start" in loc ? loc.start : loc;
  }
  if (!node) {
    return panic("Missing report location");
  }
  return context.sourceCode.getLocFromIndex(node.range[0]);
};

const offerPosition = (context: Context, diagnostic: Diagnostic) => {
  const { line, column } = reportStart(context, diagnostic);
  const text =
    context.sourceCode.lines.at(line - 1) ?? panic("Missing source line");
  // The visitor uses UTF-16 offsets. Bun's JSON reporter counts UTF-8 bytes.
  return `${line}:${Buffer.byteLength(text.slice(0, column)) + 1}`;
};

// A generator can only be consumed once. Hand the materialized edits back
// to Oxlint so measuring an offer cannot consume its replacement.
export const observedEdits = (result: ReturnType<FixFn>) => {
  if (!result || "range" in result) {
    return { edits: result, offered: Boolean(result) };
  }
  const edits = Array.from(result);
  return { edits, offered: edits.some(Boolean) };
};

type Callback = NonNullable<Visitor[string]>;

// Loaded only by the local profiler. Leave ordinary lint visitors untouched.
export const profilePlugin = (plugin: Plugin, output: string): Plugin => {
  const pluginName = plugin.meta?.name ?? panic("Expected a named plugin");
  const rules = Object.entries(plugin.rules).map(([name, rule]) => {
    if (!("createOnce" in rule)) {
      return panic(`Expected createOnce for ${name}`);
    }
    const id = `${pluginName}/${name}`;
    const instrumented: CreateOnceRule = {
      ...rule,
      createOnce(context) {
        let ms = 0;
        let reports = 0;
        const offers: string[] = [];
        const flush = () => {
          appendFileSync(
            output,
            `${JSON.stringify({
              id,
              file: context.filename,
              ms,
              reports,
              offers,
              fixable: Boolean(rule.meta?.fixable),
            })}\n`,
          );
        };
        const visitor = rule.createOnce(
          Object.create(context, {
            report: {
              value(diagnostic: Diagnostic) {
                reports++;
                const fix = diagnostic.fix;
                if (!fix) {
                  context.report(diagnostic);
                  return;
                }
                context.report({
                  ...diagnostic,
                  fix(fixer) {
                    const { edits, offered } = observedEdits(fix(fixer));
                    if (offered) {
                      offers.push(offerPosition(context, diagnostic));
                    }
                    return edits;
                  },
                });
              },
            },
          }),
        );
        const { before, after, ...callbacks } = visitor;
        const timed =
          (fn: Callback): Callback =>
          (node) => {
            const start = performance.now();
            fn(node);
            ms += performance.now() - start;
          };
        return {
          ...Object.fromEntries(
            Object.entries(callbacks).map(([key, fn]) => [
              key,
              fn && timed(fn),
            ]),
          ),
          before() {
            reports = 0;
            offers.length = 0;
            const start = performance.now();
            const run = before?.();
            ms = performance.now() - start;
            // Oxlint omits after() for a skipped file.
            if (run === false) {
              flush();
            }
            return run;
          },
          after() {
            const start = performance.now();
            after?.();
            ms += performance.now() - start;
            flush();
          },
        };
      },
    };
    return [name, instrumented] as const;
  });
  return { ...plugin, rules: Object.fromEntries(rules) };
};
