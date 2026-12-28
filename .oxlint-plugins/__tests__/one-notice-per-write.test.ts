import { describe, expect, test } from "bun:test";
import path from "node:path";

import { NOTIFIERS, secondNotices } from "../one-notice-per-write.ts";
import { lintSingleRule } from "./lint-single-rule.ts";

const ROOT = path.resolve(import.meta.dir, "../..");
// Imports resolve from here to the hooks of the web app itself.
const CALLER = path.join(ROOT, "apps/web/src/features/caller.tsx");

const NOTIFY = 'import { notifyUserError } from "@/lib/errors/user-toast";';
const REPORTING = `${NOTIFY}
const useSave = () => useMutation({
  mutationFn: save,
  onError: (error) => { notifyUserError(error, "Not saved"); },
});`;
const SILENT = `${NOTIFY}
const useSave = () => useMutation({ mutationFn: save });`;

/** The first line of each second notice in a caller of `useSave`. */
const found = (hook: string, caller: string) => {
  const text = `${hook}\n${caller}`;
  return secondNotices(CALLER, text).map(({ range }) =>
    text.slice(range[0], range[1]).split("\n").at(0),
  );
};

const inComponent = (body: string) =>
  `const Caller = () => { const save = useSave(); ${body} };`;

const NOTIFYING_CALLERS = {
  "a callback of the call":
    "save.mutate(value, { onError: (error) => notifyUserError(error, text) });",
  "a named callback":
    "const failed = (error) => notifyUserError(error, text); save.mutate(value, { onError: failed });",
  "a helper that notifies":
    "const report = (error) => notifyUserError(error, text); save.mutate(value, { onError: (error) => report(error) });",
  "a catch block":
    "const run = async () => { try { await save.mutateAsync(value); } catch (error) { notifyUserError(error, text); } };",
  "a caught promise":
    "save.mutateAsync(value).catch((error) => notifyUserError(error, text));",
  "a kept outcome":
    "const run = async () => { const result = await Result.tryPromise(async () => await save.mutateAsync(value)); if (Result.isError(result)) { notifyUserError(result.error, text); } };",
  "an outer mutation":
    "useMutation({ mutationFn: async () => await save.mutateAsync(value), onError: (error) => notifyUserError(error, text) });",
} as const;

describe("one notice per write", () => {
  for (const [name, body] of Object.entries(NOTIFYING_CALLERS)) {
    test(`${name} is reported only when the write reports itself`, () => {
      expect(found(REPORTING, inComponent(body))).toHaveLength(1);
      expect(found(SILENT, inComponent(body))).toEqual([]);
    });
  }

  test("a destructured send is followed to its hook", () => {
    expect(
      found(
        REPORTING,
        "const Caller = () => { const { mutate: send } = useSave(); send(value, { onError: (error) => notifyUserError(error, text) }); };",
      ),
    ).toHaveLength(1);
  });

  test("a callback that only repairs the screen stays", () => {
    expect(
      found(
        REPORTING,
        inComponent("save.mutate(value, { onError: () => reset() });"),
      ),
    ).toEqual([]);
  });

  test("a wrapper hook and shared options count as the write", () => {
    const caller = inComponent(NOTIFYING_CALLERS["a callback of the call"]);
    const options = `${NOTIFY}
const shared = { onError: (error) => notifyUserError(error, "Not saved") };`;
    expect(
      found(
        `${options}\nconst useSave = () => { const inner = useMutation({ ...shared, mutationFn: save }); return inner; };`,
        caller,
      ),
    ).toHaveLength(1);
    expect(
      found(
        `${REPORTING.replace("useSave", "useInner")}\nconst useSave = () => useInner();`,
        caller,
      ),
    ).toHaveLength(1);
  });

  test("another binding of the same name is not the write", () => {
    expect(
      found(
        REPORTING,
        "const Caller = ({ save }) => { save.mutate(value, { onError: (error) => notifyUserError(error, text) }); };",
      ),
    ).toEqual([]);
  });

  test("a prop is followed by the hook its type names", () => {
    const send = NOTIFYING_CALLERS["a callback of the call"];
    const typed = [
      `const Caller = ({ save }: Props) => { ${send} };
type Props = { save: ReturnType<typeof useSave> };`,
      `const useCaller = (save: Save) => { ${send} };
type Save = Pick<ReturnType<typeof useSave>, "mutate">;`,
    ];
    for (const caller of typed) {
      expect(found(REPORTING, caller)).toHaveLength(1);
      expect(found(SILENT, caller)).toEqual([]);
    }
  });

  test("a mutation held in an object is followed to its hook", () => {
    const send =
      "save.mutate(value, { onError: (error) => notifyUserError(error, text) });";
    const callers = [
      `const Caller = (props: Props) => { props.${send} };
type Props = { save: ReturnType<typeof useSave> };`,
      `const useActions = () => { const save = useSave(); return { save }; };
const Caller = () => { const actions = useActions(); actions.${send} };`,
    ];
    for (const caller of callers) {
      expect(found(REPORTING, caller)).toHaveLength(1);
      expect(found(SILENT, caller)).toEqual([]);
    }
  });

  test("the web app's own hooks are read from their modules", () => {
    const calling = (source: string, hook: string, args = "") =>
      secondNotices(
        CALLER,
        `${NOTIFY}
import { ${hook} as useSave } from "${source}";
const Caller = () => {
  const save = useSave(${args});
  ${NOTIFYING_CALLERS["a callback of the call"]}
};`,
      ).length;
    expect(
      calling("@/lib/workspaces/mutations/entities", "useMoveEntity"),
    ).toBe(1);
    expect(calling("@/lib/workspaces/mutations/views", "useDeleteView")).toBe(
      1,
    );
    // Its caller chooses who reports the failure.
    expect(
      calling(
        "@/lib/workspaces/mutations",
        "useDeleteWorkspace",
        '{ errorOwner: "dialog" }',
      ),
    ).toBe(0);
  });

  test("every notifier is exported by its owner", async () => {
    // Parsed, not loaded: the module starts only with the web app's settings.
    const owner = await Bun.file(
      path.join(ROOT, "apps/web/src/lib/errors/user-toast.ts"),
    ).text();
    const { exports } = new Bun.Transpiler({ loader: "ts" }).scan(owner);
    expect([...NOTIFIERS].filter((name) => !exports.includes(name))).toEqual(
      [],
    );
  });

  test("the rule reports the line of the second notice alone", async () => {
    const lines = async (hook: string) =>
      await lintSingleRule(
        "one-notice-per-write",
        `${hook}
const Caller = () => {
  const save = useSave();
  save.mutate(value, {
    onError: (error) => notifyUserError(error, text),
  });
};`,
        { sourcePath: "apps/web/src/features/caller.tsx" },
      );
    expect(await lines(REPORTING)).toEqual([9]);
    expect(await lines(SILENT)).toEqual([]);
  });
});
