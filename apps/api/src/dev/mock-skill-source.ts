import { Result } from "better-result";

import { filterCatalogueByKind, isGithubSkillEntry } from "@stll/catalogue";
import type { LoadedGithubSkillEntry } from "@stll/catalogue";

import type {
  SafeOutboundFetchError,
  SafeOutboundFetchResponse,
} from "@/api/lib/safe-outbound-fetch";

// The test stack's side of a skill the catalogue keeps on GitHub. The stack
// asks nothing of the network, so the catalogue's own entries say which
// folders exist, and each folder holds invented files: never the text of the
// published skill, only its name and licence.

const RESOURCE_PATH = "references/checklist.md";

const filesOf = ({ license, slug }: LoadedGithubSkillEntry) => ({
  "SKILL.md": [
    "---",
    `name: ${slug}`,
    `description: Invented instructions of ${slug} for the test stack.`,
    `license: ${license}`,
    "---",
    "",
    `Answer every point of \`${RESOURCE_PATH}\`.`,
  ].join("\n"),
  [RESOURCE_PATH]: `Invented checklist of ${slug}.`,
});

/** Every file of one repository at one commit, by its path there. */
const repositoryFiles = (repo: string, rev: string) =>
  new Map(
    filterCatalogueByKind("skill")
      .filter(isGithubSkillEntry)
      .filter((entry) => entry.repo === repo && entry.rev === rev)
      .flatMap((entry) =>
        Object.entries(filesOf(entry)).map(
          ([path, content]) =>
            [
              entry.directory ? `${entry.directory}/${path}` : path,
              content,
            ] as const,
        ),
      ),
  );

/** A folder's id: the commit, then the folder's path in a form a URL keeps. */
const folderId = (rev: string, folder: string) =>
  `${rev}-${new TextEncoder().encode(folder).toHex()}`;

const readFolderId = (id: string) => {
  const [rev = "", folder = ""] = id.split("-");
  return {
    rev,
    folder: new TextDecoder().decode(Uint8Array.fromHex(folder)),
  };
};

const readTree = (repo: string, id: string, recursive: boolean) => {
  const { folder, rev } = readFolderId(id);
  const prefix = folder ? `${folder}/` : "";
  const within = [...repositoryFiles(repo, rev)].filter(([path]) =>
    path.startsWith(prefix),
  );
  if (within.length === 0) {
    return null;
  }
  const folders = new Set<string>();
  const files = within.flatMap(([path, content]) => {
    const relative = path.slice(prefix.length);
    const parents = relative.split("/").slice(0, -1);
    for (const index of parents.keys()) {
      folders.add(parents.slice(0, index + 1).join("/"));
    }
    return [
      {
        path: relative,
        type: "blob",
        size: Buffer.byteLength(content, "utf-8"),
      },
    ];
  });
  const tree = [
    ...[...folders].map((path) => ({
      path,
      type: "tree",
      sha: folderId(rev, `${prefix}${path}`),
    })),
    ...files,
  ].filter(({ path }) => recursive || !path.includes("/"));
  return JSON.stringify({ sha: id, tree, truncated: false });
};

const TREE_PATH =
  /^\/repos\/(?<repo>[^/]+\/[^/]+)\/git\/trees\/(?<id>[0-9a-f-]+)$/u;
const FILE_PATH =
  /^\/(?<repo>[^/]+\/[^/]+)\/(?<rev>[0-9a-f]{40})\/(?<path>.+)$/u;

/** The answer GitHub would give, or null when it has nothing there. */
const readSource = ({ hostname, pathname, searchParams }: URL) => {
  if (hostname === "api.github.com") {
    const { id = "", repo = "" } = TREE_PATH.exec(pathname)?.groups ?? {};
    return readTree(repo, id, searchParams.has("recursive"));
  }
  const {
    path = "",
    repo = "",
    rev = "",
  } = FILE_PATH.exec(pathname)?.groups ?? {};
  return repositoryFiles(repo, rev).get(decodeURIComponent(path)) ?? null;
};

const SOURCE_HOSTS: ReadonlySet<string> = new Set([
  "api.github.com",
  "raw.githubusercontent.com",
]);

type Answer = Result<SafeOutboundFetchResponse, SafeOutboundFetchError>;

/** Answers requests for skill sources; every other request goes out as before. */
export const answerSkillSources =
  <Options extends { url: string | URL }>(
    send: (options: Options) => Promise<Answer>,
  ) =>
  async (options: Options): Promise<Answer> => {
    const url = new URL(options.url);
    if (!SOURCE_HOSTS.has(url.hostname)) {
      return await send(options);
    }
    const found = readSource(url);
    return Result.ok({
      body: new TextEncoder().encode(found ?? "Not Found").buffer,
      headers: new Headers(),
      ok: found !== null,
      status: found === null ? 404 : 200,
    });
  };
