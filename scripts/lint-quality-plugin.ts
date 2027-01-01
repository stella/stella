import type {
  Context,
  CreateOnceRule,
  Diagnostic,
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
                if (diagnostic.fix) {
                  const start = reportStart(context, diagnostic);
                  offers.push(`${start.line}:${start.column + 1}`);
                }
                context.report(diagnostic);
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
