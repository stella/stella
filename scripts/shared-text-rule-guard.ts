export const SHARED_TEXT_RULE_VERSIONS_PATH =
  "packages/case-law-ingestion-core/src/shared-text-rule-versions.json";

type RuleRegion = ({ from: string } | { after: string }) & {
  until?: string;
  independentParserVersion?: true;
};

type RuleImport = { specifier: string; names: string[] };

type RuleSource = {
  path: string;
  regions?: RuleRegion[];
  imports?: RuleImport[];
};

type RuleReplay = { version: number; sources: string[] } & (
  { type: "baseline" } | { type: "pending-enrolment-wave"; wave: string }
);

type SharedRule = {
  baseline: number;
  version: number;
  sources: RuleSource[];
  replay: RuleReplay[];
};

type GuardTree = {
  files: ReadonlyMap<string, string>;
  comparableSource: (file: string) => string | undefined;
  owners: ReadonlyMap<string, { parsers: ReadonlySet<string> }>;
};

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const isText = (value: unknown): value is string =>
  typeof value === "string" &&
  value.trim().length > 0 &&
  !/[\r\n]/u.test(value);

const isVersion = (value: unknown): value is number =>
  typeof value === "number" && Number.isSafeInteger(value) && value >= 1;

const hasOnlyKeys = (
  value: Record<string, unknown>,
  keys: readonly string[],
): boolean => Object.keys(value).every((key) => keys.includes(key));

const isRegion = (value: unknown): value is RuleRegion =>
  isRecord(value) &&
  hasOnlyKeys(value, ["from", "after", "until", "independentParserVersion"]) &&
  ((isText(value["from"]) && value["after"] === undefined) ||
    (isText(value["after"]) && value["from"] === undefined)) &&
  (value["until"] === undefined || isText(value["until"])) &&
  (value["independentParserVersion"] === undefined ||
    value["independentParserVersion"] === true);

const uniqueStrings = (value: unknown): value is string[] =>
  Array.isArray(value) &&
  value.length > 0 &&
  value.every(isText) &&
  new Set(value).size === value.length;

const isRuleImport = (value: unknown): value is RuleImport =>
  isRecord(value) &&
  hasOnlyKeys(value, ["specifier", "names"]) &&
  isText(value["specifier"]) &&
  uniqueStrings(value["names"]);

const isRuleSource = (value: unknown): value is RuleSource =>
  isRecord(value) &&
  hasOnlyKeys(value, ["path", "regions", "imports"]) &&
  isText(value["path"]) &&
  /\.[cm]?[jt]sx?$/u.test(value["path"]) &&
  (value["regions"] === undefined ||
    (Array.isArray(value["regions"]) &&
      value["regions"].length > 0 &&
      value["regions"].every(isRegion))) &&
  (value["imports"] === undefined ||
    (Array.isArray(value["imports"]) &&
      value["imports"].length > 0 &&
      value["imports"].every(isRuleImport)));

const isReplay = (value: unknown): value is RuleReplay =>
  isRecord(value) &&
  hasOnlyKeys(value, ["type", "version", "sources", "wave"]) &&
  isVersion(value["version"]) &&
  uniqueStrings(value["sources"]) &&
  ((value["type"] === "baseline" && value["wave"] === undefined) ||
    (value["type"] === "pending-enrolment-wave" && isText(value["wave"])));

const isRule = (value: unknown): value is SharedRule =>
  isRecord(value) &&
  hasOnlyKeys(value, ["baseline", "version", "sources", "replay"]) &&
  isVersion(value["baseline"]) &&
  isVersion(value["version"]) &&
  value["version"] >= value["baseline"] &&
  Array.isArray(value["sources"]) &&
  value["sources"].length > 0 &&
  value["sources"].every(isRuleSource) &&
  Array.isArray(value["replay"]) &&
  value["replay"].every(isReplay);

const readRules = (
  files: GuardTree["files"],
  tree: "base" | "head",
  errors: string[],
): Map<string, SharedRule> => {
  const rules = new Map<string, SharedRule>();
  const json = files.get(SHARED_TEXT_RULE_VERSIONS_PATH);
  if (json === undefined) {
    return rules;
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(json);
  } catch {
    errors.push(`Shared text rules in ${tree} must be valid JSON`);
    return rules;
  }
  if (!isRecord(parsed)) {
    errors.push(`Shared text rules in ${tree} must be keyed by rule ID`);
    return rules;
  }
  for (const [id, rule] of Object.entries(parsed)) {
    if (!/^[a-z][a-z0-9]*(?:-[a-z0-9]+)*$/u.test(id) || !isRule(rule)) {
      errors.push(`Invalid shared text rule ${id} in ${tree}`);
      continue;
    }
    const versions = new Set<number>();
    for (const declaration of rule.replay) {
      if (
        (declaration.type === "baseline"
          ? declaration.version !== rule.baseline
          : declaration.version <= rule.baseline) ||
        declaration.version > rule.version ||
        versions.has(declaration.version)
      ) {
        errors.push(
          `Shared text rule ${id} has an invalid or duplicate replay declaration for version ${declaration.version} in ${tree}`,
        );
      }
      versions.add(declaration.version);
    }
    if (
      new Set(rule.sources.map(({ path }) => path)).size !== rule.sources.length
    ) {
      errors.push(`Shared text rule ${id} repeats a source path in ${tree}`);
    }
    rules.set(id, rule);
  }
  return rules;
};

type RuleSourceEntry = { id: string; source: RuleSource };

type SourceProjection = {
  outside: string;
  owned: ReadonlyMap<string, readonly string[]>;
};

type RuleSourceOptions = {
  file: string;
  code: string;
  entries: readonly RuleSourceEntry[];
  errors: string[];
};

// Parser source comparison normalizes specifiers and removes the padding inside braces.
const NAMED_IMPORT = /^(import|export) \{([^}]+)\} from "([^"]+)";$/u;

const projectSource = ({
  file,
  code,
  entries,
  errors,
}: RuleSourceOptions): SourceProjection => {
  const lines = code.split("\n");
  const regions = new Map<number, { id: string; keepOutside: boolean }>();
  const imports = new Map<string, string>();
  const owned = new Map<string, string[]>();
  const outside: string[] = [];
  const findLine = (prefix: string) => {
    const index = lines.findIndex((line) => line.startsWith(prefix));
    return index === -1 ||
      lines.some((line, cursor) => cursor > index && line.startsWith(prefix))
      ? -1
      : index;
  };
  for (const { id, source } of entries) {
    const declareRegion = (
      start: number,
      end: number,
      keepOutside: boolean,
    ) => {
      for (let cursor = start; cursor < end; cursor += 1) {
        if (regions.has(cursor)) {
          errors.push(
            `Overlapping shared text rule regions in ${file} at line ${cursor + 1}`,
          );
          return;
        }
        regions.set(cursor, { id, keepOutside });
      }
    };
    if (source.regions === undefined && source.imports === undefined) {
      declareRegion(0, lines.length, false);
    } else {
      for (const region of source.regions ?? []) {
        const after = "after" in region;
        const startMarker = after ? region.after : region.from;
        const start = findLine(startMarker);
        const end =
          region.until === undefined ? lines.length : findLine(region.until);
        if (start === -1 || end <= start) {
          errors.push(
            `Shared text rule ${id} has a missing, repeated or reversed source boundary in ${file}: ${startMarker}`,
          );
          continue;
        }
        declareRegion(
          after ? start + 1 : start,
          end,
          region.independentParserVersion === true,
        );
      }
    }
    for (const { specifier, names } of source.imports ?? []) {
      for (const name of names) {
        const key = `${specifier}:${name}`;
        if (imports.has(key)) {
          errors.push(`Overlapping shared text rule import ${key} in ${file}`);
        }
        imports.set(key, id);
      }
    }
  }
  const record = (id: string, value: string) => {
    const pieces = owned.get(id) ?? [];
    pieces.push(value);
    owned.set(id, pieces);
  };
  for (const [index, line] of lines.entries()) {
    const regionOwner = regions.get(index);
    if (regionOwner !== undefined) {
      record(regionOwner.id, line);
      if (regionOwner.keepOutside) {
        outside.push(line);
      }
      continue;
    }
    const match = imports.size > 0 ? NAMED_IMPORT.exec(line) : null;
    const declaration = match?.at(1);
    const bindings = match?.at(2);
    const specifier = match?.at(3);
    if (
      declaration === undefined ||
      bindings === undefined ||
      specifier === undefined
    ) {
      outside.push(line);
      continue;
    }
    const unowned = bindings
      .split(",")
      .map((binding) => binding.trim())
      .filter((binding) => {
        const identifier = binding.split(" as ").at(0) ?? "";
        const owner = imports.get(`${specifier}:${identifier}`);
        if (owner === undefined) {
          return true;
        }
        record(owner, `${declaration} ${binding} from ${specifier}`);
        return false;
      });
    if (unowned.length > 0) {
      outside.push(
        `${declaration} {${unowned.join(", ")}} from "${specifier}";`,
      );
    }
  }
  return { outside: outside.join("\n"), owned };
};

const projectTree = (
  tree: GuardTree,
  rules: ReadonlyMap<string, SharedRule>,
  errors: string[],
): Map<string, SourceProjection> => {
  const files = new Map<string, RuleSourceEntry[]>();
  for (const [id, rule] of rules) {
    for (const source of rule.sources) {
      const entries = files.get(source.path) ?? [];
      entries.push({ id, source });
      files.set(source.path, entries);
    }
  }
  const projections = new Map<string, SourceProjection>();
  for (const [file, entries] of files) {
    const code = tree.comparableSource(file);
    if (code === undefined) {
      errors.push(`Shared text rule source is missing: ${file}`);
      continue;
    }
    projections.set(file, projectSource({ file, code, entries, errors }));
  }
  return projections;
};

const readsRule = (
  source: ReadonlySet<string>,
  rule: SharedRule | undefined,
): boolean => rule?.sources.some(({ path }) => source.has(path)) ?? false;

const consumersOf = (
  tree: GuardTree,
  rule: SharedRule,
  previous?: { tree: GuardTree; rule: SharedRule },
) =>
  [...tree.owners]
    .flatMap(([source, owner]) => {
      const oldOwner = previous?.tree.owners.get(source);
      return readsRule(owner.parsers, rule) ||
        (oldOwner !== undefined && readsRule(oldOwner.parsers, previous?.rule))
        ? [source]
        : [];
    })
    .toSorted();

export const readSharedTextRuleConsumers = (tree: GuardTree) => {
  const errors: string[] = [];
  const consumers = Object.fromEntries(
    [...readRules(tree.files, "head", errors)].map(([id, rule]) => [
      id,
      consumersOf(tree, rule),
    ]),
  );
  return { consumers, errors };
};

type SharedRuleComparison = {
  base: GuardTree;
  head: GuardTree;
  hasNewUnchangedMarker: (path: string) => boolean;
};

const checkBaselineReaders = (
  { head, errors }: { head: GuardTree; errors: string[] },
  id: string,
  rule: SharedRule,
) => {
  const baseline = rule.replay.find(({ type }) => type === "baseline");
  if (baseline === undefined || rule.version !== rule.baseline) {
    return;
  }
  const readers = consumersOf(head, rule);
  if (JSON.stringify(baseline.sources.toSorted()) !== JSON.stringify(readers)) {
    errors.push(
      `Shared text rule ${id} baseline readers must match the registered readers: ${readers.join(", ")}`,
    );
  }
};

const changedPublishedAudiences = (original: SharedRule, rule: SharedRule) =>
  original.replay.filter((previous) => {
    const current = rule.replay.find(
      ({ version }) => version === previous.version,
    );
    return (
      current === undefined ||
      current.type !== previous.type ||
      JSON.stringify(current.sources.toSorted()) !==
        JSON.stringify(previous.sources.toSorted())
    );
  });

export const compareSharedTextRules = ({
  base,
  head,
  hasNewUnchangedMarker,
}: SharedRuleComparison) => {
  const errors: string[] = [];
  const oldRules = readRules(base.files, "base", errors);
  const newRules = readRules(head.files, "head", errors);
  // A new rule describes the already-installed baseline. Project the same
  // regions in both trees so registration cannot hide a simultaneous change.
  const baselineRules = new Map([...newRules, ...oldRules]);
  const before = projectTree(base, baselineRules, errors);
  const after = projectTree(head, newRules, errors);
  const sourcePaths = new Set([...before.keys(), ...after.keys()]);
  const changedRules = new Map<string, Set<string>>();
  for (const path of sourcePaths) {
    const previous = before.get(path)?.owned;
    const current = after.get(path)?.owned;
    for (const id of new Set([
      ...(previous?.keys() ?? []),
      ...(current?.keys() ?? []),
    ])) {
      if (
        JSON.stringify(previous?.get(id)) === JSON.stringify(current?.get(id))
      ) {
        continue;
      }
      const changed = changedRules.get(id) ?? new Set<string>();
      changed.add(path);
      changedRules.set(id, changed);
    }
  }

  const covered = new Map<string, Set<string>>();
  for (const [id, rule] of newRules) {
    const original = oldRules.get(id);
    const paths = changedRules.get(id);
    const changed = paths !== undefined;
    checkBaselineReaders({ head, errors }, id, rule);
    if (original === undefined) {
      if (rule.version !== rule.baseline || changed) {
        errors.push(
          `New shared text rule ${id} must register its unchanged baseline`,
        );
      }
      continue;
    }
    // Published audiences are durable obligations, even if a later parser no
    // longer consumes the rule. A version bump may append, never rewrite them.
    const changedAudiences = changedPublishedAudiences(original, rule);
    appendAudienceErrors(errors, id, changedAudiences);
    let valid = changedAudiences.length === 0;
    if (
      rule.baseline !== original.baseline ||
      rule.version < original.version
    ) {
      errors.push(
        `Shared text rule ${id} cannot change its baseline or lower its version`,
      );
      valid = false;
    }
    if (changed && [...paths].some((path) => hasNewUnchangedMarker(path))) {
      errors.push(
        `Shared text rule ${id} changed in a file marked parser-output-unchanged`,
      );
      valid = false;
    }
    if (changed && rule.version <= original.version) {
      errors.push(
        `Shared text rule ${id}: version ${rule.version} must exceed base ${original.version}; changed: ${[...paths].join(", ")}`,
      );
      continue;
    }
    if (rule.version <= original.version) {
      continue;
    }
    const consumers = consumersOf(head, rule, { tree: base, rule: original });
    const replay = rule.replay.find(({ version }) => version === rule.version);
    if (
      replay === undefined ||
      JSON.stringify(replay.sources.toSorted()) !== JSON.stringify(consumers)
    ) {
      errors.push(
        `Shared text rule ${id} version ${rule.version} requires a replay declaration for exactly these registered readers: ${consumers.join(", ")}`,
      );
      valid = false;
    }
    if (valid && changed) {
      covered.set(id, new Set(consumers));
    }
  }
  for (const id of oldRules.keys()) {
    if (!newRules.has(id)) {
      errors.push(`Shared text rule registry entry ${id} cannot be removed`);
    }
  }

  return {
    errors,
    accountsFor(source: string, file: string): boolean {
      const changed = [...changedRules].filter(([, files]) => files.has(file));
      if (changed.length === 0) {
        return false;
      }
      const previous =
        before.get(file)?.outside ?? base.comparableSource(file) ?? "";
      const current =
        after.get(file)?.outside ?? head.comparableSource(file) ?? "";
      if (previous !== current) {
        return false;
      }
      return changed.every(([id]) => covered.get(id)?.has(source) === true);
    },
  };
};

const appendAudienceErrors = (
  errors: string[],
  id: string,
  changed: readonly { version: number }[],
) => {
  for (const { version } of changed) {
    errors.push(
      `Shared text rule ${id} must preserve the published replay audience for version ${version}`,
    );
  }
};
