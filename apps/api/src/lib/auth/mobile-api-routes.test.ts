/**
 * Every API path the phone app builds is one its token opens. A route missing
 * from `API_OAUTH_ROUTES` answers 403 to the app alone, so a feature that
 * works on the web and in the app's own tests is refused on a phone.
 */
import { panic } from "better-result";
import { describe, expect, test } from "bun:test";
import { fileURLToPath } from "node:url";

import { API_OAUTH_ROUTES } from "@/api/lib/auth/api-access-token";
import { isRecord } from "@/api/lib/type-guards";
import { apiApp } from "@/api/server";

const MOBILE_SRC = fileURLToPath(
  new URL("../../../../mobile/src/", import.meta.url),
);

/** Stands for what a path takes at run time. */
const HOLE = "*";
/** Two such in a row: the path goes on in a way its template does not say. */
const OPEN_END = "**";
const SERVER_URL = /^\$\{(?:session\.)?serverUrl\}/u;
/** Paths are built from at most a few helpers, each naming another. */
const MAX_DEPTH = 6;

/** The text of a template literal's `${…}` parts, braces inside included. */
const splitTemplate = (template: string) => {
  const parts: { type: "text" | "code"; value: string }[] = [];
  let text = "";
  let at = 0;
  while (at < template.length) {
    if (!template.startsWith("${", at)) {
      text += template.charAt(at);
      at += 1;
      continue;
    }
    parts.push({ type: "text", value: text });
    text = "";
    let depth = 1;
    let end = at + 2;
    while (end < template.length && depth > 0) {
      const char = template.charAt(end);
      if (char === "{") {
        depth += 1;
      } else if (char === "}") {
        depth -= 1;
      }
      end += 1;
    }
    parts.push({ type: "code", value: template.slice(at + 2, end - 1) });
    at = end;
  }
  parts.push({ type: "text", value: text });
  return parts;
};

/** Reads one template literal from its opening backtick, nested ones included. */
const readTemplate = (source: string, start: number): string => {
  let at = start + 1;
  let depth = 0;
  while (at < source.length) {
    if (source.startsWith("${", at)) {
      depth += 1;
      at += 2;
      continue;
    }
    const char = source.charAt(at);
    if (depth > 0 && char === "}") {
      depth -= 1;
    } else if (depth === 0 && char === "`") {
      return source.slice(start + 1, at);
    }
    at += 1;
  }
  return panic("A template literal does not end");
};

/** Path constants and helpers by name: `X = "/v1/…"`, `x = (…) => `…``. */
const pathNames = (source: string): Map<string, string> => {
  const names = new Map<string, string>();
  for (const { 1: name, 2: value } of source.matchAll(
    /const (\w+)(?:: [^=]+)? =\s*"(\/[^"]*)"/gu,
  )) {
    if (name !== undefined && value !== undefined) {
      names.set(name, value);
    }
  }
  for (const match of source.matchAll(
    /const (\w+) =\s*(?:\([^`;]*?\)(?:: [^=]+)? =>\s*)?`/gu,
  )) {
    const name = match[1];
    if (name !== undefined) {
      names.set(name, readTemplate(source, match.index + match[0].length - 1));
    }
  }
  return names;
};

const files = await Promise.all(
  [...new Bun.Glob("**/*.{ts,tsx}").scanSync(MOBILE_SRC)]
    .filter((file) => !/\.test\.|test-support\//u.test(file))
    .map(async (file) => {
      const source = await Bun.file(`${MOBILE_SRC}${file}`).text();
      return { file, names: pathNames(source), source };
    }),
);
const CONTRACT_SRC = fileURLToPath(
  new URL("../../../../../packages/api-contract/src/", import.meta.url),
);
/** The path constants the app shares with the server. */
const contractNames = new Map(
  (
    await Promise.all(
      [...new Bun.Glob("**/*.ts").scanSync(CONTRACT_SRC)].map(async (file) => [
        ...pathNames(await Bun.file(`${CONTRACT_SRC}${file}`).text()),
      ]),
    )
  ).flat(),
);
const exported = new Map([
  ...contractNames,
  ...files.flatMap(({ names, source }) =>
    [...names].filter(([name]) => source.includes(`export const ${name} `)),
  ),
]);

const expand = (
  template: string,
  names: ReadonlyMap<string, string>,
  depth = 0,
): string => {
  if (depth > MAX_DEPTH) {
    return HOLE;
  }
  return splitTemplate(template)
    .map(({ type, value }) => {
      if (type === "text") {
        return value;
      }
      const name = /^(\w+)(?:\(|$)/u.exec(value.trim())?.[1] ?? "";
      const known = names.get(name) ?? exported.get(name);
      if (known === undefined) {
        // Kept as written, so a constant this cannot read is reported.
        return /^[A-Z_]+_PATH$/u.test(name) ? `\${${name}}` : HOLE;
      }
      return expand(known, names, depth + 1);
    })
    .join("")
    .replaceAll(/\*+/gu, (holes) => (holes.length > 1 ? OPEN_END : HOLE));
};

const segmentsOf = (path: string): string[] =>
  (path.split("?").at(0) ?? "").split("/").filter((part) => part !== "");

/**
 * Whether a built path is `route`. A hole fills a parameter, or adds a query
 * to a word; it never stands for a word itself, which `SPELLED_OUT` names.
 */
const isRoute = (built: string, route: string): boolean => {
  const parts = segmentsOf(built);
  const template = segmentsOf(route);
  return (
    !parts.some((part) => part.includes(OPEN_END)) &&
    parts.length === template.length &&
    parts.every((part, index) => {
      const expected = template.at(index) ?? "";
      if (expected.startsWith(":")) {
        return part.startsWith(HOLE);
      }
      return part.endsWith(HOLE)
        ? part.slice(0, -HOLE.length) === expected
        : part === expected;
    })
  );
};

/**
 * What a path becomes where the app picks a word of it at run time. A path
 * missing here fails, so a new one is spelled out before it is judged.
 */
const SPELLED_OUT: Readonly<Record<string, readonly string[]>> = {
  "*/*": ["/v1/tasks/*/*/comments/*", "/v1/chat/threads/*/comments/*"],
  "/v1/chat/threads/**": [
    "/v1/chat/threads/*/shares",
    "/v1/chat/threads/*/shares/matter",
    "/v1/chat/threads/*/shares/me",
    "/v1/chat/threads/*/shares/members/*",
  ],
  "/v1/chat/threads/*/**": [
    "/v1/chat/threads/*/pin-state",
    "/v1/chat/threads/*/read-state",
  ],
  "/v1/desktop-edit-sessions/*/*": [
    "/v1/desktop-edit-sessions/*/checkpoint",
    "/v1/desktop-edit-sessions/*/events",
    "/v1/desktop-edit-sessions/*/finalize",
  ],
  "/v1/entities/*/*": ["/v1/entities/*/move", "/v1/entities/*/rename"],
  "/v1/time-timers/**": [
    "/v1/time-timers/*",
    "/v1/time-timers/*/confirm",
    "/v1/time-timers/*/pause",
    "/v1/time-timers/*/resume",
  ],
  "/v1/user-files/*/*": [
    "/v1/user-files/*/content",
    "/v1/user-files/*/thumbnail",
  ],
  "/v1/workspaces/*/*": [
    "/v1/workspaces/*/archive",
    "/v1/workspaces/*/unarchive",
  ],
};

/** Whether a helper's path is only ever the start of another's. */
const isOnlyPrefix = (name: string, source: string): boolean => {
  const uses = [
    ...source.matchAll(new RegExp(`(.{0,2})\\b${name}\\b(?! =)`, "gu")),
  ];
  return (
    uses.length > 0 &&
    uses.every(({ 1: before }) => before?.endsWith("${") === true)
  );
};

/** Each `/v1` path the app builds, with a file that builds it. */
const builtPaths = new Map<string, string>();
for (const { file, names, source } of files) {
  // Types name paths too (`/v1/tasks/${string}`); only values build one.
  const values = source.replaceAll(/^(?:export )?type [^;]*;/gmu, "");
  const prefixes = new Set(
    [...names]
      .filter(([name]) => isOnlyPrefix(name, values))
      .map(([, template]) => template),
  );
  for (const [name, template] of contractNames) {
    const path = expand(template, contractNames);
    if (
      path.startsWith("/v1/") &&
      new RegExp(`\\b${name}\\b`, "u").test(values)
    ) {
      builtPaths.set(path, file);
    }
  }
  for (const template of [
    ...[...values.matchAll(/"(\/v1\/[^"]*)"/gu)].map(({ 1: path }) => path),
    ...[...values.matchAll(/`/gu)].flatMap(({ index }) => {
      const rest = values.slice(index + 1);
      if (
        !/^(?:\$\{(?:session\.)?serverUrl\}|\/v1\/|\$\{(?:path\}|\w*(?:PATH|Path)))/u.test(
          rest,
        )
      ) {
        return [];
      }
      // The server's address in front says nothing about the path.
      return [readTemplate(values, index).replace(SERVER_URL, "")];
    }),
  ]) {
    if (template === undefined || prefixes.has(template)) {
      continue;
    }
    const path = expand(template, names);
    const spelledOut = SPELLED_OUT[path.split("?").at(0) ?? ""];
    for (const built of spelledOut ?? [path]) {
      // A path constant this cannot read is reported, never skipped.
      if (built.startsWith("/v1/") || path.startsWith("${")) {
        builtPaths.set(built, file);
      }
    }
  }
}

/**
 * Phone features whose routes are still closed to the app's token. Open a
 * route in `API_OAUTH_ROUTES` and delete its line; never add one.
 */
const CLOSED_PATHS: ReadonlySet<string> = new Set([
  "/v1/chat/local-runners",
  "/v1/files/*/e-invoice/*",
  "/v1/files/*/part/*/save",
  "/v1/files/*/structured-document/*",
  "/v1/time-timers/quick",
]);

describe("the API paths the phone app builds", () => {
  test("each is a route its token opens, or one open to everyone", () => {
    expect(builtPaths.size).toBeGreaterThan(60);
    const refused: string[] = [];
    for (const [path, file] of builtPaths) {
      const routes = apiApp.routes.filter((route) => isRoute(path, route.path));
      const opened = routes.some(
        ({ definition, method, path: template }) =>
          `${method} ${template}` in API_OAUTH_ROUTES ||
          (isRecord(definition) && definition.access === "public"),
      );
      if (CLOSED_PATHS.has(path)) {
        // An opened route leaves the list, so the list only shrinks.
        expect({ path, opened }).toEqual({ path, opened: false });
        continue;
      }
      if (!opened) {
        refused.push(
          `${path} (${file}): ${routes.map(({ method, path: template }) => `${method} ${template}`).join(", ") || "no route"}`,
        );
      }
    }
    expect(refused).toEqual([]);
  });
});
