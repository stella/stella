import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import path from "node:path";

import { CI_GENERATED_OUTPUTS } from "../packages/scripts/src/generated-files";

const REPO_ROOT = path.resolve(import.meta.dirname, "..");
const WEB_SOURCE = "apps/web/src";
const SPEC_DIRECTORY = "apps/web/e2e/ui-playground";
const METADATA = `${WEB_SOURCE}/routes/dev/-visual-metadata.ts`;
const REGISTRY = `${WEB_SOURCE}/routes/dev/-visual-registry.tsx`;
const SOURCE_EXTENSIONS = [".ts", ".tsx", ".mts", ".js", ".jsx", ".css"];
// Modules that wrap every playground page: the browser entries, the root
// route and the dev route. A change anywhere in their closure can move any
// visual, so it selects every spec.
const APP_SHELL_ENTRIES = [
  `${WEB_SOURCE}/client.tsx`,
  `${WEB_SOURCE}/router.tsx`,
  `${WEB_SOURCE}/routes/__root.tsx`,
  `${WEB_SOURCE}/routes/dev.tsx`,
];
// Boundary files affect the shell, but following their imports would reach
// every app route or playground loader instead of their owning selection.
const APP_SHELL_BOUNDARY: ReadonlySet<string> = new Set([
  ...CI_GENERATED_OUTPUTS.routeTree,
  REGISTRY,
]);
const IMPORT_CLOSURES = new Map<
  string,
  ReturnType<typeof staticImportClosure>
>();

export type PlaygroundInventory = {
  specs: readonly string[];
  registeredVisuals: ReadonlySet<string>;
  loaderByVisual: ReadonlyMap<string, readonly string[]>;
  visualsBySpec: ReadonlyMap<string, ReadonlySet<string>>;
  complete: boolean;
};

const EMITTED_SCANNER = new Bun.Transpiler({ loader: "js" });
const MODULE_LITERAL =
  /(?:"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|`(?:\\.|[^`\\])*`)/u.source;

const moduleLiteral = (expression: string) => {
  const imports = EMITTED_SCANNER.scanImports(`import(${expression})`);
  return imports.length === 1 ? imports.at(0)?.path : undefined;
};

type GlobReference = { patterns: readonly string[]; base: string | undefined };

const scanModuleReferences = (emitted: string) => {
  const urls: string[] = [];
  const globs: GlobReference[] = [];
  // Environment metadata is not a module path. Every other import.meta use
  // must be accounted for by one of the literal reference forms below.
  let followed =
    emitted.match(/\bimport\s*\.\s*meta\s*\.\s*env\b/gu)?.length ?? 0;
  const urlPattern = new RegExp(
    String.raw`\bnew\s+URL\s*\(\s*(${MODULE_LITERAL})\s*,\s*import\s*\.\s*meta\s*\.\s*url\s*,?\s*\)`,
    "gu",
  );
  for (const match of emitted.matchAll(urlPattern)) {
    const expression = match.at(1);
    const specifier =
      expression === undefined ? undefined : moduleLiteral(expression);
    if (specifier !== undefined) {
      urls.push(specifier);
      followed += 1;
    }
  }
  const array = String.raw`\[\s*(?:${MODULE_LITERAL}\s*(?:,\s*${MODULE_LITERAL}\s*)*,?\s*)?\]`;
  const globPattern = new RegExp(
    String.raw`\bimport\s*\.\s*meta\s*\.\s*glob\s*\(\s*(${MODULE_LITERAL}|${array})\s*(?:,\s*(\{[^{}]*\})\s*)?\)`,
    "gu",
  );
  for (const match of emitted.matchAll(globPattern)) {
    const expression = match.at(1);
    if (expression === undefined) {
      continue;
    }
    const literals = [...expression.matchAll(new RegExp(MODULE_LITERAL, "gu"))];
    const patterns: string[] = [];
    for (const literal of literals) {
      const specifier = moduleLiteral(literal[0]);
      if (specifier !== undefined) {
        patterns.push(specifier);
      }
    }
    if (patterns.length !== literals.length) {
      continue;
    }
    const optionText = match.at(2);
    const options: unknown =
      optionText === undefined ? {} : Bun.JSON5.parse(optionText);
    if (
      typeof options !== "object" ||
      options === null ||
      Array.isArray(options)
    ) {
      continue;
    }
    const base = "base" in options ? options.base : undefined;
    if (base !== undefined && typeof base !== "string") {
      continue;
    }
    if ("caseSensitive" in options && options.caseSensitive !== true) {
      continue;
    }
    if (
      Object.keys(options).some(
        (key) =>
          ![
            "base",
            "caseSensitive",
            "eager",
            "exhaustive",
            "import",
            "query",
          ].includes(key),
      )
    ) {
      continue;
    }
    globs.push({ patterns, base });
    followed += 1;
  }
  const references = emitted.match(/\bimport\s*\.\s*meta\b/gu)?.length ?? 0;
  return { urls, globs, complete: references === followed };
};

const SOURCE_IMPORTS = new Map<
  string,
  {
    imports: readonly string[];
    references: ReturnType<typeof scanModuleReferences>;
    complete: boolean;
  }
>();

const normalize = (file: string) =>
  file.replaceAll("\\", "/").replace(/^\.\//u, "");

const importExportTargets = (value: unknown): readonly string[] | undefined => {
  if (typeof value === "string") {
    return [value];
  }
  if (typeof value !== "object" || value === null) {
    return undefined;
  }
  const conditions = new Map<string, unknown>(Object.entries(value));
  const targets: string[] = [];
  for (const condition of ["browser", "import", "default"] as const) {
    if (conditions.has(condition)) {
      const conditionalTargets = importExportTargets(conditions.get(condition));
      if (conditionalTargets === undefined) {
        return undefined;
      }
      for (const item of conditionalTargets) {
        targets.push(item);
      }
    }
  }
  return targets.length === 0 ? undefined : targets;
};

export const registeredVisualNames = (source: string): ReadonlySet<string> => {
  const body =
    /export const visualRegistry\s*=\s*\{(?<body>[\s\S]*?)\n\}\s*as const/u.exec(
      source,
    )?.groups?.["body"];
  if (body === undefined) {
    return new Set();
  }
  return new Set(
    [
      ...body.matchAll(/^[ \t]{2}(?:"([^"]+)"|([A-Za-z_$][\w$]*))[ \t]*:/gmu),
    ].map((match) => match[1] ?? match[2] ?? ""),
  );
};

export const visualLoaderModules = (
  source: string,
  registryFile = REGISTRY,
): ReadonlyMap<string, readonly string[]> => {
  const loaders = new Map<string, readonly string[]>();
  const entries = source.matchAll(
    /^[ \t]{2}(?:"([^"]+)"|([A-Za-z_$][\w$]*)):[ \t]*\{([\s\S]*?)^[ \t]{2}\},/gmu,
  );
  for (const match of entries) {
    const name = match[1] ?? match[2];
    const body = match[3];
    if (name === undefined || body === undefined) {
      continue;
    }
    const imported = [
      ...body.matchAll(/\bimport\s*\(\s*(["'])([^"']+)\1\s*\)/gu),
    ].flatMap((entry) => (entry[2] === undefined ? [] : [entry[2]]));
    // An unknown or computed loader leaves the inventory incomplete. A loader
    // can compose several modules; every one contributes to its geometry.
    if (
      imported.length === 0 ||
      imported.length !== (body.match(/\bimport\s*\(/gu)?.length ?? 0)
    ) {
      continue;
    }
    loaders.set(
      name,
      imported.map((module) =>
        path.posix.join(path.posix.dirname(registryFile), module),
      ),
    );
  }
  return loaders;
};

export const specVisualNames = (
  source: string,
  registered: ReadonlySet<string>,
): { names: ReadonlySet<string>; complete: boolean } => {
  const names = new Set<string>();
  // Other query parameters may come before or after the visual name.
  for (const match of source.matchAll(
    /\/dev\?(?:[^"'`\s]*&)?visual=([a-z0-9-]+)(?=["'`&#])/gu,
  )) {
    if (match[1] !== undefined) {
      names.add(match[1]);
    }
  }
  // A `visual=` not followed by a literal name is computed, whatever builds
  // it (interpolation, concatenation) and whichever parameters precede it.
  // A literal that is concatenated on (`"/dev?visual=a" + suffix`) is
  // computed too: the name it ends with is only a prefix.
  const dynamic =
    /\/dev\?(?:[^"'`\s]*&)?visual=(?![a-z0-9-]+["'`&#])/u.test(source) ||
    /\/dev\?(?:[^"'`\s]*&)?visual=[a-z0-9-]*["'`]\s*\+/u.test(source);
  const registryCensus =
    dynamic && /Object\.entries\(visualRegistry\)/u.test(source);
  if (registryCensus) {
    for (const name of registered) {
      names.add(name);
    }
  }
  return { names, complete: !dynamic || registryCensus };
};

const sourceCandidate = (
  root: string,
  candidate: string,
  boundary: ReadonlySet<string> = new Set(),
): string | undefined => {
  const normalized = normalize(path.posix.normalize(candidate));
  const extension = path.posix.extname(normalized);
  let candidates: string[];
  if (!SOURCE_EXTENSIONS.includes(extension)) {
    candidates = [
      normalized,
      ...SOURCE_EXTENSIONS.map(
        (sourceExtension) => `${normalized}${sourceExtension}`,
      ),
      ...SOURCE_EXTENSIONS.map(
        (sourceExtension) => `${normalized}/index${sourceExtension}`,
      ),
    ];
  } else if (extension === ".js" || extension === ".jsx") {
    candidates = [
      normalized,
      ...SOURCE_EXTENSIONS.map(
        (sourceExtension) =>
          `${normalized.slice(0, -extension.length)}${sourceExtension}`,
      ),
    ];
  } else {
    candidates = [normalized];
  }
  return candidates.find(
    (file) =>
      boundary.has(file) ||
      (existsSync(path.join(root, file)) &&
        statSync(path.join(root, file)).isFile()),
  );
};

type WorkspaceManifest = { directory: string; manifest: unknown };

const WORKSPACE_MANIFESTS = new Map<
  string,
  ReadonlyMap<string, WorkspaceManifest> | undefined
>();

/** Workspace packages by name, read once per root: every `@stll/*` import
 *  resolves through this index. */
const workspaceManifests = (
  root: string,
): ReadonlyMap<string, WorkspaceManifest> | undefined => {
  if (WORKSPACE_MANIFESTS.has(root)) {
    return WORKSPACE_MANIFESTS.get(root);
  }
  const packagesDirectory = path.join(root, "packages");
  let manifests: Map<string, WorkspaceManifest> | undefined;
  if (existsSync(packagesDirectory)) {
    manifests = new Map();
    for (const entry of readdirSync(packagesDirectory, {
      withFileTypes: true,
    })) {
      const directory = `packages/${entry.name}`;
      const manifestFile = path.join(root, directory, "package.json");
      if (!entry.isDirectory() || !existsSync(manifestFile)) {
        continue;
      }
      const manifest: unknown = JSON.parse(readFileSync(manifestFile, "utf-8"));
      if (
        typeof manifest === "object" &&
        manifest !== null &&
        "name" in manifest &&
        typeof manifest.name === "string" &&
        !manifests.has(manifest.name)
      ) {
        manifests.set(manifest.name, { directory, manifest });
      }
    }
  }
  WORKSPACE_MANIFESTS.set(root, manifests);
  return manifests;
};

const resolveImport = (
  imported: string,
  importer: string,
  root: string,
  boundary: ReadonlySet<string>,
): { files: readonly string[]; internal: boolean; complete: boolean } => {
  const importPath = imported.split(/[?#]/u, 1)[0] ?? imported;
  let candidates: readonly string[] | undefined;
  if (importPath.startsWith(".")) {
    candidates = [path.posix.join(path.posix.dirname(importer), importPath)];
  } else if (importPath.startsWith("@/")) {
    candidates = [`${WEB_SOURCE}/${importPath.slice(2)}`];
  } else {
    const workspace = /^@stll\/([^/]+)(?:\/(.*))?$/u.exec(importPath);
    if (workspace !== null) {
      const manifests = workspaceManifests(root);
      if (manifests === undefined) {
        return { files: [], internal: true, complete: false };
      }
      const workspacePackage = manifests.get(`@stll/${workspace[1] ?? ""}`);
      if (workspacePackage === undefined) {
        const version = dependencyVersion(
          root,
          importer,
          `@stll/${workspace[1] ?? ""}`,
        );
        if (
          version !== undefined &&
          !/^(?:workspace:|file:|link:|\.{0,2}\/)/u.test(version)
        ) {
          return { files: [], internal: false, complete: true };
        }
        return { files: [], internal: true, complete: false };
      }
      const { directory: packageRoot, manifest } = workspacePackage;
      const subpath = workspace[2] === undefined ? "." : `./${workspace[2]}`;
      if (
        typeof manifest === "object" &&
        manifest !== null &&
        "exports" in manifest &&
        typeof manifest.exports === "object" &&
        manifest.exports !== null
      ) {
        const exported = Object.entries(manifest.exports).find(
          ([key]) => key === subpath,
        )?.[1];
        const targets = importExportTargets(exported);
        if (targets === undefined) {
          return { files: [], internal: true, complete: false };
        }
        candidates = targets.map((target) => `${packageRoot}/${target}`);
      } else if (
        typeof manifest === "object" &&
        manifest !== null &&
        "exports" in manifest
      ) {
        // Any other exports form (a string, an array) names the entry the
        // package really loads: the src/index fallback would guess, so only
        // a plain string root export resolves; everything else fails closed.
        const exported = manifest.exports;
        if (subpath !== "." || typeof exported !== "string") {
          return { files: [], internal: true, complete: false };
        }
        candidates = [`${packageRoot}/${exported.replace(/^\.\//u, "")}`];
      } else if (
        typeof manifest === "object" &&
        manifest !== null &&
        ["main", "module", "browser"].some((field) => field in manifest)
      ) {
        // A declared entry without exports: the src/index convention below
        // would guess past it, so the closure is unknown.
        return { files: [], internal: true, complete: false };
      }
      candidates ??= [
        `${packageRoot}/src${workspace[2] === undefined ? "/index" : `/${workspace[2]}`}`,
      ];
    }
  }
  if (candidates === undefined) {
    return { files: [], internal: false, complete: true };
  }
  const files = candidates
    .map((candidate) => sourceCandidate(root, candidate, boundary))
    .filter((file): file is string => file !== undefined);
  return {
    files,
    internal: true,
    complete: files.length === candidates.length,
  };
};

// Planning precedes installation, so package ownership comes from declarations.
const dependencyVersion = (
  root: string,
  file: string,
  name: string,
): string | undefined => {
  for (
    let directory = path.posix.dirname(file);
    ;
    directory = path.posix.dirname(directory)
  ) {
    const manifestPath = path.join(root, directory, "package.json");
    if (existsSync(manifestPath)) {
      const manifest: unknown = JSON.parse(readFileSync(manifestPath, "utf-8"));
      if (typeof manifest !== "object" || manifest === null) {
        return undefined;
      }
      for (const field of [
        "dependencies",
        "devDependencies",
        "peerDependencies",
      ]) {
        const deps: unknown = Reflect.get(manifest, field);
        if (typeof deps !== "object" || deps === null) {
          continue;
        }
        const version: unknown = Reflect.get(deps, name);
        if (typeof version === "string") {
          return version;
        }
      }
      return undefined;
    }
    if (directory === "." || directory === "") {
      return undefined;
    }
  }
};

// The files a stylesheet's `@import`s load, and whether all were resolved.
const stylesheetImports = (
  imports: readonly string[],
  file: string,
  root: string,
  boundary: ReadonlySet<string>,
): { files: string[]; complete: boolean } => {
  const files: string[] = [];
  let complete = true;
  for (const imported of imports) {
    const bare = !/^(?:[./@]|[a-z][a-z0-9+.-]*:)/iu.test(imported);
    // CSS resolves a bare path against the stylesheet first; only a path
    // with no such file is a package (`@import "tailwindcss"`).
    const relative = bare
      ? sourceCandidate(
          root,
          path.posix.join(path.posix.dirname(file), imported),
        )
      : undefined;
    if (relative !== undefined) {
      files.push(relative);
      continue;
    }
    // A bare name that is neither next to the stylesheet nor a dependency its
    // package declares (a deleted or misspelled local stylesheet) leaves the
    // closure unknown rather than reading as an external package. Declared,
    // not installed: planning runs before any install.
    if (
      bare &&
      dependencyVersion(root, file, imported.split("/", 1)[0] ?? imported) ===
        undefined
    ) {
      complete = false;
      continue;
    }
    const resolved = resolveImport(imported, file, root, boundary);
    for (const item of resolved.files) {
      files.push(item);
    }
    complete &&= resolved.complete;
  }
  return { files, complete };
};

type ModuleGlob = {
  include: readonly Bun.Glob[];
  exclude: readonly Bun.Glob[];
};

const matchesModuleGlob = (glob: ModuleGlob, file: string) =>
  glob.include.some((pattern) => pattern.match(file)) &&
  !glob.exclude.some((pattern) => pattern.match(file));

type FollowModuleReferencesOptions = {
  references: ReturnType<typeof scanModuleReferences>;
  importer: string;
  root: string;
};

const followModuleReferences = ({
  references,
  importer,
  root,
}: FollowModuleReferencesOptions) => {
  const files: string[] = [];
  const globs: ModuleGlob[] = [];
  let complete = true;
  try {
    for (const url of references.urls) {
      if (/^(?:[a-z][a-z0-9+.-]*:|\/\/)/iu.test(url)) {
        continue;
      }
      const specifier = url.split(/[?#]/u, 1).at(0) ?? "";
      const candidates = specifier.startsWith("/")
        ? [
            `apps/web/${specifier.slice(1)}`,
            `apps/web/public/${specifier.slice(1)}`,
          ]
        : [
            specifier === ""
              ? importer
              : path.posix.join(path.posix.dirname(importer), specifier),
          ];
      const resolved = candidates.flatMap((candidate) => {
        const file = sourceCandidate(root, candidate);
        return file === undefined ? [] : [file];
      });
      complete &&= resolved.length > 0;
      for (const item of resolved) {
        files.push(item);
      }
    }
    for (const reference of references.globs) {
      let directory = path.posix.dirname(importer);
      if (reference.base !== undefined) {
        if (reference.base.startsWith("/")) {
          directory = path.posix.join("apps/web", reference.base.slice(1));
        } else if (reference.base.startsWith(".")) {
          directory = path.posix.join(directory, reference.base);
        } else {
          complete = false;
          continue;
        }
      }
      const include: Bun.Glob[] = [];
      const exclude: Bun.Glob[] = [];
      for (const pattern of reference.patterns) {
        const negative = pattern.startsWith("!");
        const value = negative ? pattern.slice(1) : pattern;
        let normalized: string;
        if (value.startsWith("/")) {
          normalized = path.posix.join("apps/web", value.slice(1));
        } else if (value.startsWith("@/")) {
          normalized = path.posix.join(WEB_SOURCE, value.slice(2));
        } else if (value.startsWith(".") || negative) {
          normalized = path.posix.join(directory, value);
        } else {
          complete = false;
          continue;
        }
        // Bun's glob syntax does not cover every Vite pattern extension.
        if (/[!+@?*]\(/u.test(value)) {
          complete = false;
          continue;
        }
        const glob = new Bun.Glob(normalize(normalized));
        (negative ? exclude : include).push(glob);
      }
      const glob = { include, exclude };
      globs.push(glob);
      for (const pattern of include) {
        for (const matched of pattern.scanSync({
          cwd: root,
          onlyFiles: true,
          dot: true,
        })) {
          const file = normalize(matched);
          if (matchesModuleGlob(glob, file)) {
            files.push(file);
          }
        }
      }
    }
  } catch {
    complete = false;
  }
  return { files, globs, complete };
};

type ImportClosure = {
  files: ReadonlySet<string>;
  globs: readonly ModuleGlob[];
  complete: boolean;
};

const closureIncludes = (closure: ImportClosure, file: string) =>
  closure.files.has(file) ||
  closure.globs.some((glob) => matchesModuleGlob(glob, file));

export const staticImportClosure = (
  entry: string,
  root = REPO_ROOT,
  boundary: ReadonlySet<string> = new Set(),
): ImportClosure => {
  const files = new Set<string>();
  const globs: ModuleGlob[] = [];
  const pending = [sourceCandidate(root, entry) ?? normalize(entry)];
  const trackGlobs = (patterns: readonly ModuleGlob[]) => {
    for (const pattern of patterns) {
      globs.push(pattern);
    }
  };
  const enqueue = (paths: readonly string[]) => {
    for (const file of paths) {
      pending.push(file);
    }
  };
  let complete = true;
  for (let file = pending.pop(); file !== undefined; file = pending.pop()) {
    if (files.has(file)) {
      continue;
    }
    files.add(file);
    if (boundary.has(file)) {
      continue;
    }
    const absolute = path.join(root, file);
    if (!existsSync(absolute)) {
      complete = false;
      continue;
    }
    if (file.endsWith(".css")) {
      const source = readFileSync(absolute, "utf-8");
      const imports = [
        ...source.matchAll(
          /@import\s+(?:url\(\s*["']?([^"')\s]+)["']?\s*\)|["']([^"']+)["'])/gu,
        ),
      ]
        .map((match) => match[1] ?? match[2])
        .filter((imported): imported is string => imported !== undefined)
        // A resource query or hash names the same file (`tokens.css?theme`).
        .map((imported) => imported.split(/[?#]/u, 1)[0] ?? imported);
      const resolved = stylesheetImports(imports, file, root, boundary);
      enqueue(resolved.files);
      complete &&= resolved.complete;
      // Assets a stylesheet references (`url(./background.svg)`) render with
      // it, so a local one joins the closure; one that cannot be found leaves
      // the closure unknown.
      for (const match of source.matchAll(
        /url\(\s*["']?([^"')\s]+)["']?\s*\)/gu,
      )) {
        const reference = match[1];
        if (
          reference === undefined ||
          /^(?:[a-z][a-z0-9+.-]*:|#|\/)/iu.test(reference)
        ) {
          continue;
        }
        const asset = normalize(
          path.posix.join(
            path.posix.dirname(file),
            reference.split(/[?#]/u)[0] ?? reference,
          ),
        );
        if (existsSync(path.join(root, asset))) {
          pending.push(asset);
        } else if (sourceCandidate(root, asset) === undefined) {
          complete = false;
        }
      }
      continue;
    }
    if (!/\.[cm]?[jt]sx?$/u.test(file)) {
      continue;
    }
    const loader = file.endsWith("x") ? "tsx" : "ts";
    const source = readFileSync(absolute, "utf-8");
    const scanKey = `${loader}\0${source}`;
    let scanned = SOURCE_IMPORTS.get(scanKey);
    if (scanned === undefined) {
      let imports: readonly string[];
      let references: ReturnType<typeof scanModuleReferences>;
      let importComplete = true;
      try {
        const transpiler = new Bun.Transpiler({ loader, logLevel: "error" });
        // `scanImports` on JSX throws on warnings the transform only logs (a
        // `key` after a spread), so the imports come from the emitted code.
        const emitted = transpiler.transformSync(source);
        imports = EMITTED_SCANNER.scanImports(emitted).map(
          ({ path: imported }) => imported,
        );
        references = scanModuleReferences(emitted);
        // A computed `import(...)` names no module the scan can follow. The
        // emitted code has no comments or type-only imports, so any call beyond
        // the literal ones leaves the closure unknown.
        const dynamicCalls = emitted.match(/\bimport\s*\(/gu)?.length ?? 0;
        const literalCalls = [
          ...emitted.matchAll(
            new RegExp(
              String.raw`\bimport\s*\(\s*(${MODULE_LITERAL})\s*[,)]`,
              "gu",
            ),
          ),
        ].filter((match) => {
          const expression = match.at(1);
          return (
            expression !== undefined && moduleLiteral(expression) !== undefined
          );
        }).length;
        if (dynamicCalls > literalCalls) {
          importComplete = false;
        }
      } catch {
        // A file the transpiler cannot parse is followed as far as the plain
        // scan reaches, but its closure is not known to be complete.
        importComplete = false;
        references = { urls: [], globs: [], complete: false };
        imports = [
          ...source.matchAll(/(?:from\s*|import\s*\()(["'])([^"']+)\1/gu),
        ]
          .map((match) => match[2])
          .filter((imported): imported is string => imported !== undefined);
      }
      scanned = {
        imports,
        references,
        complete: importComplete && references.complete,
      };
      SOURCE_IMPORTS.set(scanKey, scanned);
    }
    complete &&= scanned.complete;
    const followed = followModuleReferences({
      references: scanned.references,
      importer: file,
      root,
    });
    enqueue(followed.files);
    trackGlobs(followed.globs);
    complete &&= followed.complete;
    for (const imported of scanned.imports) {
      const resolved = resolveImport(imported, file, root, boundary);
      enqueue(resolved.files);
      if (!resolved.complete && resolved.internal) {
        complete = false;
      }
    }
  }
  return { files, globs, complete };
};

// Every spec the runner's testMatch takes, whatever it measures: a narrower
// list here leaves a spec out of CI without failing anything.
const isPlaygroundSpec = (file: string) => file.endsWith(".spec.ts");

export const readPlaygroundInventory = (
  root = REPO_ROOT,
): PlaygroundInventory => {
  const registeredVisuals = registeredVisualNames(
    readFileSync(path.join(root, METADATA), "utf-8"),
  );
  const loaderByVisual = visualLoaderModules(
    readFileSync(path.join(root, REGISTRY), "utf-8"),
  );
  const specs = readdirSync(path.join(root, SPEC_DIRECTORY))
    .filter(isPlaygroundSpec)
    .map((file) => `${SPEC_DIRECTORY}/${file}`)
    .toSorted();
  const visualsBySpec = new Map<string, ReadonlySet<string>>();
  let complete =
    registeredVisuals.size > 0 &&
    loaderByVisual.size === registeredVisuals.size;
  for (const spec of specs) {
    const mapping = specVisualNames(
      readFileSync(path.join(root, spec), "utf-8"),
      registeredVisuals,
    );
    visualsBySpec.set(spec, mapping.names);
    complete &&= mapping.complete && mapping.names.size > 0;
    for (const name of mapping.names) {
      complete &&= registeredVisuals.has(name) && loaderByVisual.has(name);
    }
  }
  for (const name of registeredVisuals) {
    complete &&= loaderByVisual.has(name);
  }
  return { specs, registeredVisuals, loaderByVisual, visualsBySpec, complete };
};

/** The app shell's import closure; incomplete when any entry is missing or
 *  reaches an internal module the selector cannot resolve. */
export const appShellClosure = (root = REPO_ROOT): ImportClosure => {
  const files = new Set<string>();
  const globs: ModuleGlob[] = [];
  let complete = true;
  for (const entry of APP_SHELL_ENTRIES) {
    const cacheKey = `${root}\0shell\0${entry}`;
    const closure =
      IMPORT_CLOSURES.get(cacheKey) ??
      staticImportClosure(entry, root, APP_SHELL_BOUNDARY);
    IMPORT_CLOSURES.set(cacheKey, closure);
    complete &&= closure.complete;
    for (const item of closure.globs) {
      globs.push(item);
    }
    for (const file of closure.files) {
      files.add(file);
    }
  }
  return { files, globs, complete };
};

export const isSharedPlaygroundHarness = (file: string): boolean => {
  const normalized = normalize(file);
  if (
    normalized === "bun.lock" ||
    normalized === "package.json" ||
    normalized === "apps/web/package.json" ||
    normalized.startsWith("patches/") ||
    /^(?:apps\/web\/)?(?:vite|tailwind|postcss)\.config\.[^/]+$/u.test(
      normalized,
    ) ||
    normalized.startsWith("apps/web/public/") ||
    /^packages\/[^/]+\/package\.json$/u.test(normalized) ||
    normalized === "apps/web/e2e/playwright.ui-playground.config.ts" ||
    normalized === METADATA ||
    normalized === REGISTRY ||
    normalized === "apps/web/src/routes/dev.tsx" ||
    normalized === "apps/web/src/routes/dev/-dev.page.tsx" ||
    normalized === "apps/web/src/routes/dev/-dev.pending.tsx" ||
    normalized === "apps/web/src/routes/dev/-visual-search.ts" ||
    normalized.startsWith("apps/web/e2e/helpers/") ||
    normalized.startsWith("packages/ui/src/styles/")
  ) {
    return true;
  }
  return (
    normalized.startsWith(`${SPEC_DIRECTORY}/`) && !isPlaygroundSpec(normalized)
  );
};

const webCompilerInputs = (root: string) => {
  const files = new Set(["tsconfig.json", "apps/web/tsconfig.json"]);
  let complete = true;
  for (const file of files) {
    if (!existsSync(path.join(root, file))) {
      complete = false;
      continue;
    }
    let config: unknown;
    try {
      config = Bun.JSONC.parse(readFileSync(path.join(root, file), "utf-8"));
    } catch {
      complete = false;
      continue;
    }
    if (
      typeof config !== "object" ||
      config === null ||
      Array.isArray(config)
    ) {
      complete = false;
      continue;
    }
    if (!("extends" in config)) {
      continue;
    }
    const bases = [config.extends].flat();
    for (const base of bases) {
      if (typeof base !== "string") {
        complete = false;
        continue;
      }
      const resolved = [base, `${base}.json`]
        .map((specifier) => resolveImport(specifier, file, root, new Set()))
        .find((candidate) => candidate.complete && candidate.files.length > 0);
      if (resolved === undefined) {
        complete = false;
        continue;
      }
      for (const dependency of resolved.files) {
        files.add(dependency);
      }
    }
  }
  return { files, complete };
};

const isWebOrPackage = (file: string) =>
  file.startsWith("apps/web/") || file.startsWith("packages/");

const isKnownSource = (file: string) =>
  (file.startsWith(`${WEB_SOURCE}/`) ||
    /^packages\/[^/]+\/src\//u.test(file)) &&
  SOURCE_EXTENSIONS.some((extension) => file.endsWith(extension));

export const selectGeometrySpecs = (
  changedFiles: readonly string[],
  root = REPO_ROOT,
): readonly string[] => {
  const inventory = readPlaygroundInventory(root);
  const changed = new Set(
    changedFiles
      .map(normalize)
      .filter(
        (file) =>
          !/\.mdx?$/iu.test(file) ||
          file.startsWith(`${WEB_SOURCE}/`) ||
          /^packages\/[^/]+\/src\//u.test(file),
      ),
  );
  if (changed.size === 0) {
    return [];
  }
  if (!inventory.complete || [...changed].some(isSharedPlaygroundHarness)) {
    return inventory.specs;
  }
  const compiler = webCompilerInputs(root);
  if (
    !compiler.complete ||
    [...changed].some((file) => compiler.files.has(file))
  ) {
    return inventory.specs;
  }
  if (![...changed].some(isWebOrPackage)) {
    return [];
  }
  // Only source and stylesheet imports are traced. Any other file a page can
  // reach (an image, a font, an asset a stylesheet references with url())
  // is not, so changing one selects every spec.
  if (
    [...changed].some(
      (file) =>
        (file.startsWith(`${WEB_SOURCE}/`) ||
          /^packages\/[^/]+\/src\//u.test(file)) &&
        !SOURCE_EXTENSIONS.some((extension) => file.endsWith(extension)),
    )
  ) {
    return inventory.specs;
  }
  const shell = appShellClosure(root);
  if (
    !shell.complete ||
    [...changed].some((file) => closureIncludes(shell, file))
  ) {
    return inventory.specs;
  }
  const selected = new Set<string>();
  const unclassified = new Set(
    [...changed].filter(
      (file) =>
        isWebOrPackage(file) &&
        !isKnownSource(file) &&
        !(file.startsWith(`${SPEC_DIRECTORY}/`) && isPlaygroundSpec(file)),
    ),
  );
  const closures = new Map<string, ReturnType<typeof staticImportClosure>>();
  for (const spec of inventory.specs) {
    if (changed.has(spec)) {
      selected.add(spec);
      continue;
    }
    for (const visual of inventory.visualsBySpec.get(spec) ?? []) {
      const loaders = inventory.loaderByVisual.get(visual);
      if (loaders === undefined) {
        return inventory.specs;
      }
      for (const loader of loaders) {
        const cacheKey = `${root}\0${loader}`;
        const closure =
          closures.get(loader) ??
          IMPORT_CLOSURES.get(cacheKey) ??
          staticImportClosure(loader, root);
        closures.set(loader, closure);
        IMPORT_CLOSURES.set(cacheKey, closure);
        if (!closure.complete) {
          return inventory.specs;
        }
        for (const file of unclassified) {
          if (closureIncludes(closure, file)) {
            unclassified.delete(file);
          }
        }
        if ([...changed].some((file) => closureIncludes(closure, file))) {
          selected.add(spec);
        }
      }
    }
  }
  if (unclassified.size > 0) {
    return inventory.specs;
  }
  return [...selected].toSorted();
};

/**
 * What the selection would have cost: for each change set (one line of
 * whitespace-separated paths), how many specs it selects.
 */
export const replaySelection = (
  changeSets: readonly (readonly string[])[],
): { runs: number; selecting: number; meanSpecs: number } => {
  const counts = changeSets.map((files) => selectGeometrySpecs(files).length);
  const selecting = counts.filter((count) => count > 0).length;
  const total = counts.reduce((sum, count) => sum + count, 0);
  return {
    runs: counts.length,
    selecting,
    meanSpecs: counts.length === 0 ? 0 : total / counts.length,
  };
};

if (import.meta.main) {
  const [flag, file] = process.argv.slice(2);
  if (flag === "--replay" && file !== undefined) {
    const changeSets = readFileSync(file, "utf-8")
      .split("\n")
      .map((line) => line.split(/\s+/u).filter((entry) => entry !== ""))
      .filter((files) => files.length > 0);
    console.log(JSON.stringify(replaySelection(changeSets)));
  } else {
    const changedPaths = process.env["UI_PLAYGROUND_CHANGED_PATHS"];
    const files =
      changedPaths === undefined
        ? process.argv.slice(2)
        : readFileSync(changedPaths, "utf-8").split("\0").filter(Boolean);
    console.log(JSON.stringify(selectGeometrySpecs(files)));
  }
}
