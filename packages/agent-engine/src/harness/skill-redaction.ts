import { panic } from "better-result";
import { homedir } from "node:os";

import { normalizeUnicode } from "@stll/text-normalize";

import type { HarnessSkillFolder, HarnessTurn } from "./adapter";
import { followedPath, type TouchedPath } from "./approval-paths";
import type {
  HarnessEvent,
  HarnessToolCall,
  HarnessToolResult,
} from "./events";
import type { HarnessStepOutput } from "./step-output";

/**
 * What a turn sends to stella about its skill folders. A tool call's input and
 * result, and an approval's summary, are recorded as the run's messages, and a
 * skill is meant to stay on the member's computer. So a skill folder's path is
 * shown as `<skill:name>` wherever a harness reports it in a known spelling,
 * and a call that touched one reports its status and not what it read. Whether
 * it touched one is asked by the end of a path (`placeNamedIn`), because a shell
 * has more ways to write the start than a list can hold; that answer never
 * changes what is shown.
 *
 * This works from what the harness reports, so it cannot see what a call does
 * without naming a path (a `cd` in one call and a relative `cat` in the next),
 * or what the model writes in its own words.
 */

export type SkillPathScope = {
  folders: readonly HarnessSkillFolder[];
  /** The plugin that links to the folders, for a harness that needs one. */
  plugin: { dir: string; name: string } | null;
};

/** What the spelling of a path depends on: this computer's, by default. */
export type SkillComputer = {
  home: string;
  platform: NodeJS.Platform;
  /** Where a folder's links lead; `null` when that is unknown. */
  followed: (folder: string) => string | null;
};

const thisComputer = (): SkillComputer => ({
  home: homedir(),
  platform: process.platform,
  followed: followedPath,
});

type Rule = { pattern: RegExp; replacement: string };

const escapeForPattern = (text: string) =>
  text.replaceAll(/[.*+?^${}()|[\]\\]/gu, (special) => `\\${special}`);

/** One form for names that are compared: a system may split an accent off. */
const composed = (text: string) => normalizeUnicode(text, "NFC");

/** `text` as a pattern that takes each letter with its accent or split. */
const inAnyForm = (text: string) =>
  Array.from(composed(text), (letter) => {
    const split = normalizeUnicode(letter, "NFD");
    return split === letter
      ? escapeForPattern(letter)
      : `(?:${letter}|${split})`;
  }).join("");

const WINDOWS_DRIVE = /^[A-Za-z]:/u;

const HOME_NAMES = ["~", "$HOME", `\${HOME}`];
const WINDOWS_HOME_NAMES = [
  ...HOME_NAMES,
  "%USERPROFILE%",
  "%HOMEDRIVE%%HOMEPATH%",
  "$env:USERPROFILE",
  `\${env:USERPROFILE}`,
];

/** The names a shell has for the home folder. */
const homeNames = (platform: NodeJS.Platform) =>
  platform === "win32" ? WINDOWS_HOME_NAMES : HOME_NAMES;

/** `literal` from the home folder on, under each of its names. */
const homeRelative = (literal: string, computer: SkillComputer) => {
  const { platform } = computer;
  const home = composed(computer.home);
  const inHome =
    platform === "win32"
      ? literal.toLowerCase().startsWith(`${home.toLowerCase()}\\`)
      : literal.startsWith(`${home}/`);
  return inHome
    ? homeNames(platform).map((name) => `${name}${literal.slice(home.length)}`)
    : [];
};

/** The spellings of one path that are shown as the skill's name. */
const spellings = (literal: string, computer: SkillComputer) => [
  ...new Set(
    [literal, ...homeRelative(literal, computer)].flatMap((spelling) => [
      spelling,
      spelling.replaceAll("\\", "/"),
      // A result's content is JSON, which doubles a backslash.
      spelling.replaceAll("\\", "\\\\"),
      // As a shell writes a path with a space.
      spelling.replaceAll(" ", "\\ "),
    ]),
  ),
];

/** Each folder a skill is reached by, and the name shown for it. */
const shownFolders = ({ folders, plugin }: SkillPathScope) =>
  folders.flatMap(({ name, path }) => [
    { literal: path, replacement: `<skill:${name}>` },
    ...(plugin === null
      ? []
      : [
          {
            literal: `${plugin.dir}/skills/${name}`,
            replacement: `<skill:${name}>`,
          },
          {
            literal: `${plugin.dir}\\skills\\${name}`,
            replacement: `<skill:${name}>`,
          },
        ]),
  ]);

const rulesFor = (scope: SkillPathScope, computer: SkillComputer): Rule[] => {
  const { folders, plugin } = scope;
  return [
    ...shownFolders(scope),
    ...(plugin === null
      ? []
      : [
          ...folders.map(({ name }) => ({
            literal: `${plugin.name}:${name}`,
            replacement: `<skill:${name}>`,
          })),
          { literal: plugin.dir, replacement: "<skill:plugin>" },
        ]),
  ]
    .toSorted((one, other) => other.literal.length - one.literal.length)
    .flatMap(({ literal, replacement }) =>
      // An approval names a folder by where its links lead.
      [
        ...new Set(
          [literal, computer.followed(literal) ?? literal].map(composed),
        ),
      ]
        .flatMap((folder) => spellings(folder, computer))
        .map((spelling) => ({
          // Not a longer name that merely starts the same; a full stop that
          // ends a sentence is not part of a name, and a split accent is.
          pattern: new RegExp(
            `${inAnyForm(spelling)}(?![\\w\\p{M}-]|\\.[\\w.-])`,
            computer.platform === "win32" || WINDOWS_DRIVE.test(spelling)
              ? "giu"
              : "gu",
          ),
          replacement,
        })),
    );
};

/** Any run of separators and the quotes beside them as one `/`. */
const withPlainSeparators = (text: string) =>
  text
    .replaceAll(/[\\/]["'\\/]*/gu, "/")
    // From the first quote of a run only, so a long one is read once.
    .replaceAll(/(?<!["'])["']+\//gu, "/")
    .replaceAll(/(?:\/\.)+(?=\/)/gu, "");

/**
 * The two ways to read a text's backslashes: as separators, and as a shell or
 * JSON reads one before a space, a sign or a line break's letter. One text can
 * hold both, so a path is looked for in each. PowerShell escapes with a
 * backtick. `joined` reads quoted parts that code puts together
 * (`".claude" / "skills"`, `join("skills", "lease")`) as one path; `null`
 * where the text has none.
 */
const readingsOf = (said: string) => {
  const text = composed(said).replaceAll(/`(?=[ ()&])/gu, "");
  const unescaped = text.replaceAll(
    /(\\+)([^\\]?)/gu,
    (run, slashes: string, next: string) => {
      if (/[nrt]/u.test(next) && slashes.length % 2 === 1) {
        return " ";
      }
      return next === "" || /[\p{L}\p{N}_./-]/u.test(next) ? run : next;
    },
  );
  const joined = unescaped.replaceAll(
    /["'](?:[\s)]*[,/+]\s*[a-z]{0,2}|[\s)]+(?:-ChildPath\s+)?)["']/giu,
    "/",
  );
  return {
    written: [...new Set([text, unescaped])].map(withPlainSeparators),
    joined: joined === unescaped ? null : withPlainSeparators(joined),
  };
};

/** Not inside a longer name; a colour code before one is no part of it. */
const NAME_STARTS = String.raw`(?:(?<![\p{L}\p{N}_.-])|(?<=\[[\d;]{0,16}m))`;
const NAME_ENDS = String.raw`(?![\p{L}\p{N}_-]|\.[\p{L}\p{N}_.-])`;
/** What stands for a folder by another name: `~`, `$NAME`, `${…}`, `%NAME%`. */
const STAND_IN = String.raw`(?:[~%}!]|[$~][\p{L}\p{N}_:.-]+)`;
/** A part with a wildcard, or one that ends in a stand-in: it may be any. */
const ABOVE_UNKNOWN = new RegExp(String.raw`${STAND_IN}$|[*?\]]`, "u");
/** A plain name in a folder, whole: no wildcard, variable or command in it. */
const PLAIN_NAME = String.raw`[\p{L}\p{N}_.@+~-]*[\p{L}\p{N}_](?:[\s;&|<>)"',:/]|\x60(?![\p{L}\p{N}_$])|$)`;
/**
 * After a folder that holds a skill: the path ends there, or goes on with a
 * wildcard, a variable or a command. One that goes on to a plain name is
 * another place.
 */
const HOLDER_ENDS = String.raw`(?:(?!/)${NAME_ENDS}|/(?!${PLAIN_NAME}))`;

const partsOf = (folder: string) =>
  composed(folder)
    .split(WINDOWS_DRIVE.test(folder) ? /[\\/]+/u : /\/+/u)
    .filter((part) => part !== "");

const DRIVE_PART = /^([A-Za-z]):$/u;
const partPattern = (part: string) =>
  escapeForPattern(withPlainSeparators(part));

/** The end of a path: a name, and the pattern of what stands before it. */
type PathEnd = { before: string; name: string };

/**
 * The end of the path with these parts: its last two, or its last one right
 * after a stand-in, which may replace all before it (`~/lease`). A drive is a
 * part, and `/c` names it too.
 */
const pathEnds = (parts: readonly string[]): PathEnd[] => {
  const [parent, last] = [parts.at(-2), parts.at(-1)];
  if (last === undefined) {
    return [];
  }
  const name = partPattern(last);
  if (parent === undefined) {
    const rooted = String.raw`(?<![^\s=:(])/`;
    const drive = DRIVE_PART.exec(last)?.at(1);
    return drive === undefined
      ? [{ before: rooted, name }]
      : [
          { before: NAME_STARTS, name },
          { before: `${rooted}(?:mnt/)?`, name: drive },
        ];
  }
  const parentName = partPattern(parent).replace(DRIVE_PART, "$1:?");
  return [
    { before: BEFORE_STAND_IN, name },
    { before: `${NAME_STARTS}${parentName}/`, name },
  ];
};

const BEFORE_STAND_IN = `${STAND_IN}/`;

/** Whether a path's end is names only. */
const isSpelledOut = ({ before }: PathEnd) => before !== BEFORE_STAND_IN;

/** The home folder as code asks for it. */
const HOME_IN_CODE = String.raw`(?:(?<![\p{L}\p{N}_])(?:user)?home(?:dir)?\(\)|env(?:iron)?(?:\.get)?[.(["']{1,3}(?:HOME|USERPROFILE)${NAME_ENDS})`;

/** Whether a part with wildcards can stand for `name`, by its two ends. */
const wildcardTakes = (part: string, name: string) => {
  const first = part.search(/[*?[]/u);
  const last = Math.max(
    part.lastIndexOf("*"),
    part.lastIndexOf("?"),
    part.lastIndexOf("]"),
  );
  return (
    first !== -1 &&
    last >= first &&
    name.startsWith(part.slice(0, first)) &&
    name.endsWith(part.slice(last + 1)) &&
    // Without `*` each wildcard stands for one letter.
    (part.includes("*") ||
      part.replaceAll(/\[[^[\]]*\]/gu, "?").length === name.length)
  );
};

/**
 * Whether a text names one of `folders` with a wildcard for the folder that
 * holds it (`~/.claude/*` + `/lease`). The wildcard has to be able to stand for
 * the holder, and the part before it for what the holder is in, so a project's
 * `src/*` + `/docs` names no skill called `docs`.
 */
const holderByWildcard = (
  folders: readonly (readonly string[])[],
  inOneCase: (text: string) => string,
) => {
  /** What each name is in, outermost first; skills in one folder share it. */
  const above = new Map<string, Map<string, string[]>>();
  for (const folder of folders) {
    const parts = folder.map((part) => inOneCase(withPlainSeparators(part)));
    const name = parts.at(-1) ?? "";
    const rest = parts.slice(0, -1);
    above.set(
      name,
      (above.get(name) ?? new Map<string, string[]>()).set(
        rest.join("/"),
        rest,
      ),
    );
  }
  const pattern = new RegExp(
    `[*?\\]][^\\s/]{0,64}/(${[...above.keys()].map(escapeForPattern).join("|")})${NAME_ENDS}`,
    "gu",
  );
  return (text: string, from: "written" | "joined") => {
    const said = inOneCase(text);
    // The `*` of `find -path` goes across folders, as `**` does.
    const acrossFolders = /\s-i?(?:path|wholename)\s/u.test(said)
      ? /^\*+$/u
      : /^\*{2,}$/u;
    for (const { index, 0: found, 1: name = "" } of said.matchAll(pattern)) {
      const slash = index + found.length - name.length - 1;
      const holder = nameBefore(said, slash);
      const end = slash - holder.length - 1;
      const parent = said[end] === "/" ? nameBefore(said, end) : "";
      const anyParent =
        parent === ""
          ? from === "written"
          : parent === "." || ABOVE_UNKNOWN.test(parent);
      for (const rest of above.get(name)?.values() ?? []) {
        if (
          wildcardTakes(holder, rest.at(-1) ?? "") &&
          (anyParent ||
            parent === rest.at(-2) ||
            (acrossFolders.test(holder) && rest.includes(parent)))
        ) {
          return true;
        }
      }
    }
    return false;
  };
};

/** The longest name a file system takes. */
const NAME_MAX_LENGTH = 255;

/** The part of a path that ends at `end`. */
const nameBefore = (text: string, end: number) => {
  let start = end;
  while (
    start > 0 &&
    end - start < NAME_MAX_LENGTH &&
    !/[\s"'=(:,;/]/u.test(text.charAt(start - 1))
  ) {
    start -= 1;
  }
  return text.slice(start, end);
};

/** One pattern for all `ends`, each followed by `after`. */
const anyEnd = (ends: readonly PathEnd[], after: string) => {
  const names = new Map<string, Set<string>>();
  for (const { before, name } of ends) {
    names.set(before, (names.get(before) ?? new Set()).add(name));
  }
  return [...names]
    .map(([before, found]) => `${before}(?:${[...found].join("|")})${after}`)
    .join("|");
};

/**
 * Whether a text names a skill folder, or the folder that holds it, by the end
 * of its path. A shell can enter or list the holder first
 * (`cd ~/skills && cat lease/SKILL.md`).
 */
const placeNamedIn = (scope: SkillPathScope, computer: SkillComputer) => {
  const { home, platform } = computer;
  const folders = shownFolders(scope)
    .flatMap(({ literal }) => [literal, computer.followed(literal) ?? literal])
    .map(partsOf)
    .filter((parts) => parts.length > 0);
  // macOS and Windows find a folder whatever the case of its name.
  const anyCase =
    platform !== "linux" ||
    folders.some(([root]) => root !== undefined && DRIVE_PART.test(root));
  const compiled = (pattern: string) =>
    new RegExp(pattern, anyCase ? "iu" : "u");
  const inOneCase = (text: string) => (anyCase ? text.toLowerCase() : text);
  const placed = (parts: readonly string[]) => inOneCase(parts.join("/"));

  const named = (parts: readonly (readonly string[])[], before: string) =>
    anyEnd(
      parts.map((folder) => ({
        before,
        name: partPattern(folder.at(-1) ?? ""),
      })),
      NAME_ENDS,
    );
  const holders = folders
    .map((parts) => parts.slice(0, -1))
    .filter((parts) => parts.length > 0);
  const holderEnds = holders.flatMap(pathEnds);
  const inHome = folders.filter(
    (parts) => placed(parts.slice(0, -1)) === placed(partsOf(home)),
  );
  const homes = `${NAME_STARTS}(?:${homeNames(platform).map(escapeForPattern).join("|")})`;

  const folderEnds = folders.flatMap(pathEnds);
  const byWildcard = holderByWildcard(folders, inOneCase);
  const byNames = compiled(
    [
      anyEnd(folderEnds.filter(isSpelledOut), NAME_ENDS),
      ...(holderEnds.length === 0
        ? []
        : [anyEnd(holderEnds.filter(isSpelledOut), HOLDER_ENDS)]),
    ].join("|"),
  );
  const alone = compiled(
    [
      anyEnd(folderEnds, NAME_ENDS),
      ...(holderEnds.length === 0 ? [] : [anyEnd(holderEnds, HOLDER_ENDS)]),
      ...(inHome.length === 0
        ? []
        : [String.raw`${homes}/(?=[^\s/]*[*?[{$%\x60])`]),
    ].join("|"),
  );
  // Patterns that name a place where a text holds both.
  const together = [
    // Back from another folder beside it.
    ...(holderEnds.length === 0
      ? []
      : [[anyEnd(holderEnds, NAME_ENDS), named(folders, String.raw`\.\./`)]]),
    // `~` alone is an ordinary sign: it counts beside the folder's own name.
    ...(inHome.length === 0
      ? []
      : [
          [
            `${homes}(?!/)${NAME_ENDS}|${HOME_IN_CODE}`,
            named(inHome, NAME_STARTS),
          ],
        ]),
  ].map((patterns) => patterns.map(compiled));
  return {
    /** In what an agent wrote: a command, code or a question. */
    written: (text: string) => {
      const { written, joined } = readingsOf(text);
      return (
        // Two quoted texts side by side are a path only by the names in them: a
        // sign that ends one (`"100%", "docs"`) stands for no folder.
        (joined !== null &&
          (byNames.test(joined) || byWildcard(joined, "joined"))) ||
        written.some(
          (said) =>
            alone.test(said) ||
            together.some((patterns) =>
              patterns.every((pattern) => pattern.test(said)),
            ) ||
            byWildcard(said, "written"),
        )
      );
    },
    /**
     * In what a step gave back. That is often source text, where `$ROOT/docs`
     * or `"skills", "docs"` names no folder of this computer: names only.
     */
    printed: (text: string) =>
      readingsOf(text).written.some((said) => byNames.test(said)),
  };
};

/**
 * Whether a step's output holds a text that names a skill: `printed`, or
 * `written` for what an agent told its subagent.
 */
const outputNames = (
  output: HarnessStepOutput,
  {
    written,
    printed,
  }: Record<"written" | "printed", (text: string) => boolean>,
) => {
  switch (output.type) {
    case "command":
      return printed(output.output);
    case "diff":
      return output.files.some(
        ({ path, movedTo, diff }) =>
          printed(path) ||
          (movedTo !== undefined && printed(movedTo)) ||
          printed(diff),
      );
    case "conversation":
      return output.entries.some(({ role, text: said }) =>
        role === "prompt" ? written(said) : printed(said),
      );
    case "image":
      return printed(output.path);
    default:
      output satisfies never;
      return panic("Unhandled step output");
  }
};

/** Whether a text names a skill: by a path that `shown` rewrites or its end. */
const namesIn = (
  shown: (text: string) => string,
  place: ReturnType<typeof placeNamedIn>,
) => ({
  written: (text: string) => shown(text) !== text || place.written(text),
  printed: (text: string) => shown(text) !== text || place.printed(text),
});

const createRedactor = (scope: SkillPathScope, computer: SkillComputer) => {
  const rules = rulesFor(scope, computer);
  /** Calls known to have touched a skill, by id, for their later events. */
  const touched = new Set<string>();
  /** The subagent step each call of a subagent ran in, by the call's id. */
  const parents = new Map<string, string>();

  const text = (value: string) => {
    let current = value;
    for (const { pattern, replacement } of rules) {
      current = current.replaceAll(pattern, () => replacement);
    }
    return current;
  };

  const anything = (value: unknown): unknown => {
    if (typeof value === "string") {
      return text(value);
    }
    if (Array.isArray(value)) {
      return value.map(anything);
    }
    if (typeof value === "object" && value !== null) {
      return Object.fromEntries(
        Object.entries(value).map(([key, entry]) => [key, anything(entry)]),
      );
    }
    return value;
  };

  const names = namesIn(text, placeNamedIn(scope, computer));

  /** Whether any text in `value`, which an agent wrote, names a skill. */
  const touches = (value: unknown): boolean => {
    if (typeof value === "string") {
      return names.written(value);
    }
    if (Array.isArray(value)) {
      return value.some(touches);
    }
    return (
      typeof value === "object" &&
      value !== null &&
      Object.values(value).some(touches)
    );
  };

  const placeOf = (place: TouchedPath): TouchedPath => ({
    ...place,
    path: text(place.path),
  });

  /**
   * `id` touched a skill, and so did every subagent it ran in: what a
   * subagent wrote or reported may quote what its step read, with no path
   * beside it to tell.
   */
  const touch = (id: string) => {
    touched.add(id);
    let parent = parents.get(id);
    // A subagent is marked once: ids a harness made name each other end here.
    while (parent !== undefined && !touched.has(parent)) {
      touched.add(parent);
      parent = parents.get(parent);
    }
  };

  const toolCall = ({
    localInput,
    ...call
  }: HarnessToolCall): HarnessToolCall => {
    if (call.parentCallId !== undefined) {
      parents.set(call.id, call.parentCallId);
    }
    if (touches(call.input) || touches(localInput)) {
      touch(call.id);
    }
    return { ...call, input: anything(call.input) };
  };

  // A step that touched a skill keeps nothing it produced, not even on this
  // computer: a skill's licensed text is the harness's to read, never the
  // member's to open.
  const result = (
    id: string,
    outcome: HarnessToolResult,
  ): HarnessToolResult => {
    if (touched.has(id) || names.printed(outcome.content)) {
      // What it returned names a skill: the subagents it ran in may quote it.
      touch(id);
      return {
        content: JSON.stringify({
          status: outcome.status === "failed" ? "failed" : "completed",
        }),
        status: outcome.status,
      };
    }
    if (
      outcome.localOutput === undefined ||
      !outputNames(outcome.localOutput, names)
    ) {
      return outcome;
    }
    touch(id);
    return { content: outcome.content, status: outcome.status };
  };

  return (event: HarnessEvent): HarnessEvent => {
    switch (event.type) {
      case "tool.started":
        return { ...event, toolCall: toolCall(event.toolCall) };
      case "tool.completed": {
        const call = toolCall(event.toolCall);
        return {
          ...event,
          toolCall: call,
          result: result(call.id, event.result),
        };
      }
      case "approval.requested": {
        const call = toolCall(event.request.toolCall);
        const { paths, fields, grants, lasting, reason } = event.request;
        // What it asks about can name a skill where the call does not.
        if (touches([paths, fields, grants, lasting, reason])) {
          touch(call.id);
        }
        return {
          ...event,
          request: {
            ...event.request,
            toolCall: call,
            paths: event.request.paths.map(placeOf),
            fields: event.request.fields.map((field) =>
              field.type === "value"
                ? { ...field, name: text(field.name), value: text(field.value) }
                : {
                    ...field,
                    path: placeOf(field.path),
                    movedTo:
                      field.movedTo === null ? null : placeOf(field.movedTo),
                    content: text(field.content),
                  },
            ),
            grants: event.request.grants.map((grant) =>
              grant.type === "folder"
                ? {
                    ...grant,
                    folder: placeOf(grant.folder),
                  }
                : { ...grant, name: text(grant.name) },
            ),
            lasting:
              event.request.lasting === null
                ? null
                : {
                    option:
                      event.request.lasting.option === null
                        ? null
                        : text(event.request.lasting.option),
                  },
            reason:
              event.request.reason === null ? null : text(event.request.reason),
          },
        };
      }
      case "question.requested": {
        const call = toolCall(event.request.toolCall);
        if (touches(event.request.questions)) {
          touch(call.id);
        }
        return {
          ...event,
          request: {
            ...event.request,
            toolCall: call,
            // An option's label is also the answer the harness takes back, so
            // it stays as asked; the text around it is shown, not answered.
            questions: event.request.questions.map((question) => ({
              ...question,
              header: text(question.header),
              prompt: text(question.prompt),
              options: question.options.map((option) => ({
                ...option,
                description: text(option.description),
              })),
            })),
          },
        };
      }
      case "turn.failed":
        return {
          ...event,
          failure: {
            ...event.failure,
            message: text(event.failure.message),
          },
        };
      case "session.started":
        return event.continuation.type === "resume_unavailable"
          ? {
              ...event,
              continuation: {
                ...event.continuation,
                message: text(event.continuation.message),
              },
            }
          : event;
      case "text.delta":
      case "text.completed":
      case "reasoning.completed":
      case "interaction.resolved":
      case "input.settled":
      case "notice":
      case "model.rerouted":
      case "turn.completed":
      case "turn.interrupted":
        return event;
      default:
        event satisfies never;
        return panic("Unhandled harness event");
    }
  };
};

/** The one filter both adapters put over a turn's events. */
export const redactingSkillPaths = (
  turn: HarnessTurn,
  scope: SkillPathScope,
  computer: SkillComputer = thisComputer(),
): HarnessTurn => {
  if (scope.folders.length === 0) {
    return turn;
  }
  const redact = createRedactor(scope, computer);
  const events = async function* () {
    for await (const event of turn.events) {
      yield redact(event);
    }
  };
  return {
    events: events(),
    respond: turn.respond,
    steer: turn.steer,
    interrupt: turn.interrupt,
    release: turn.release,
    dispose: turn.dispose,
    sessionLost: turn.sessionLost,
  };
};
