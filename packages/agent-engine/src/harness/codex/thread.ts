import { panic, Result } from "better-result";
import path from "node:path";
import * as v from "valibot";

import {
  CHAT_LOCAL_RUN_STELLA_WRITES_BY_HARNESS,
  type ChatLocalRunStellaWrites,
  type ChatLocalRunWebSearchOf,
} from "@stll/api-contract/chat-run-target";
import { isPathInside } from "@stll/portable-path";

import {
  type HarnessCompletionInput,
  type HarnessRunPolicy,
  HarnessStartError,
  type HarnessTurnInput,
  webSearchOf,
} from "../adapter";
import { type HarnessContinuation, lostSessionContinuation } from "../events";
import {
  BROWSER_TOOLS_THAT_MAY_ASK,
  MEMBER_WAIT_CALL_TIMEOUT_SECONDS,
} from "../member-wait";
import { sandboxReads } from "../sandbox-reads";
import {
  loadableSkillFolders,
  realPathOf,
  realSkillFile,
} from "../skill-folders";
import { directOnlyServerName } from "../tool-parts";
import type { AppServerClient } from "./app-server-client";
import { readableCodexMessage } from "./errors";
import type { GitConfigFolder } from "./git-identity";
import {
  type CodexPermissionsAsked,
  keepsPermissions,
  keepsProfile,
} from "./permissions-in-effect";
import {
  CODEX_APPROVALS_REVIEWER,
  type CodexFolderTrust,
  type CodexThreadRequest,
  type CodexThreadSettings,
  SkillsListResponseSchema,
  ThreadResponseSchema,
} from "./protocol";

/**
 * Opening the Codex thread a turn runs in: a new one, the native session
 * the caller asked to resume, or a fork of it through an earlier turn. Both
 * read metadata only (stella holds the transcript) and unarchive an archived
 * session first. When the session cannot be reopened, a new thread starts
 * and the outcome says why, so the turn falls back to the portable
 * transcript visibly; a session another Codex process holds open fails the
 * turn instead.
 *
 * Every request names the approval policy. A Codex that refuses the request
 * is asked once more without it, and no thread is used, however it was opened,
 * unless Codex reports it at the permissions asked for or stricter
 * (`permissions-in-effect.ts`).
 */

const SANDBOX_MODE = {
  workspace: "workspace-write",
} as const satisfies Record<HarnessRunPolicy["fs"], string>;
/**
 * Whether the run's network policy lets the sandbox reach the network; a
 * level may still turn it off (`CODEX_LEVEL`). A limited network never gets
 * this far: `startTurn` refuses it, as Codex cannot keep a turn to it.
 */
const NETWORK_ACCESS: Readonly<Record<HarnessRunPolicy["network"], boolean>> = {
  open: true,
  closed: false,
  allowlist: false,
  ask: false,
};
/**
 * The approval modes Codex runs in, named one by one so a new mode is never
 * offered by default. Not plan: the pinned app-server has plan mode only as
 * an experimental turn parameter.
 */
export const CODEX_APPROVAL_MODES = [
  "ask",
  "auto",
  "full_auto",
] as const satisfies readonly HarnessRunPolicy["approvals"][];
type CodexApprovalMode = (typeof CODEX_APPROVAL_MODES)[number];

export const isCodexApprovalMode = (
  mode: HarnessRunPolicy["approvals"],
): mode is CodexApprovalMode =>
  CODEX_APPROVAL_MODES.some((supported) => supported === mode);

/**
 * Codex's settings per approval mode, strictly ordered: each level allows
 * everything the one below it does and more, so a ceiling at a level never
 * yields a higher level's settings. Commands always run inside the workspace
 * sandbox, and leaving it is always asked about; stella relays the question.
 * `never` is not used: it would turn those questions into silent refusals.
 *
 * Codex has no policy that applies file changes without asking while asking
 * before commands: `untrusted` asks before both, `on-request` before neither.
 * Auto keeps the command gate, so it asks before file changes too.
 * - `ask`: `untrusted`, no network in the sandbox. Asks before file changes
 *   and before any command Codex does not know to be read-only; a command
 *   that needs the network asks to leave the sandbox.
 * - `auto`: `untrusted`, network on. Asks before file changes and before any
 *   command Codex does not know to be read-only.
 * - `full_auto`: `on-request`, network on. File changes inside the workspace
 *   and commands inside the sandbox run without asking.
 */
const CODEX_LEVEL = {
  ask: { approvalPolicy: "untrusted", networkAccess: false },
  auto: { approvalPolicy: "untrusted", networkAccess: true },
  full_auto: { approvalPolicy: "on-request", networkAccess: true },
} as const satisfies Record<
  CodexApprovalMode,
  { approvalPolicy: "untrusted" | "on-request"; networkAccess: boolean }
>;
/**
 * Codex's `web_search` setting for each way its search runs: live search of
 * the web, one that opens only pages its search index knows, or none. Codex
 * cannot pause a search for approval, so the contract's table never asks it
 * to. Codex has `indexed` from `CODEX_INDEXED_SEARCH_SINCE`. The launch
 * check refuses an earlier one (`harness-compatibility.json`); a CLI replaced
 * by one while its last probe still counts fails the run instead.
 */
export const CODEX_INDEXED_SEARCH_SINCE = "0.142.0";
const WEB_SEARCH_MODE = {
  unasked: "live",
  indexed: "indexed",
  off: "disabled",
} as const satisfies Record<ChatLocalRunWebSearchOf<"codex">, string>;
/**
 * Codex's approval mode for stella's tools, for each way a write runs.
 * `writes` asks about every tool whose annotations do not say it is
 * read-only, one without annotations included.
 */
const STELLA_TOOLS_APPROVAL_MODE = {
  asks: "writes",
  unasked: "approve",
} as const satisfies Record<ChatLocalRunStellaWrites, string>;
/** A dotted config key carries the name, so it must stay a bare TOML key. */
const MCP_SERVER_NAME = /^[A-Za-z0-9_-]+$/u;

/** The skills Codex installs with itself; none comes from a member's files. */
const SYSTEM_SKILL_SCOPE = "system";

const ARCHIVED = /\barchived\b|\bunarchive\b/iu;
const SESSION_MISSING = /no rollout found|not found/iu;
/**
 * Another Codex process (the Codex app, the command line, an editor) holds
 * the thread open and with it the only right to write it, until it unloads
 * the thread.
 */
const ACTIVE_WRITER = /\bthread \S+ already has an active writer\b/u;

const skillsRefused = (message: string) =>
  new HarnessStartError({ reason: "start_rejected", message });

/**
 * Gives the app server this turn's skill folders and answers every skill to
 * switch off for the thread. A run's skills are Codex's own and the `SKILL.md`
 * of each listed folder, and nothing else: Codex also loads the working
 * directory's skills, the member's own, and anything under a root, however deep
 * and through any link. The roots last as long as this process, one turn, and
 * nothing is written to the Codex home. A turn whose skills cannot be
 * established does not run.
 */
const establishSkills = async (
  client: AppServerClient,
  input: HarnessTurnInput,
): Promise<Result<readonly string[], HarnessStartError>> => {
  const folders = await loadableSkillFolders(input.skillFolders);
  if (folders.length > 0) {
    const set = await client.request("skills/extraRoots/set", {
      extraRoots: folders.map(({ path: folder }) => folder),
    });
    if (Result.isError(set)) {
      return Result.err(skillsRefused(set.error.message));
    }
  }
  const listed = await client.request("skills/list", {
    cwds: [input.workspaceDir],
    forceReload: true,
  });
  if (Result.isError(listed)) {
    return Result.err(skillsRefused(listed.error.message));
  }
  const parsed = v.safeParse(SkillsListResponseSchema, listed.value);
  if (!parsed.success) {
    return Result.err(
      skillsRefused(
        "The harness answered skills/list with an unexpected shape.",
      ),
    );
  }
  // A listing without the run's own folder named nothing it would load there,
  // so switching off what it named would leave that folder's skills on.
  const workspace = await realPathOf(input.workspaceDir);
  const listsWorkspace = await Promise.all(
    parsed.output.data.map(
      async ({ cwd }) =>
        cwd === input.workspaceDir || (await realPathOf(cwd)) === workspace,
    ),
  );
  if (!listsWorkspace.includes(true)) {
    return Result.err(
      skillsRefused("The harness listed no skills for the run's folder."),
    );
  }
  // A skill discovery could not read is in no listing, so nothing would
  // switch it off.
  if (parsed.output.data.some(({ errors }) => errors.length > 0)) {
    return Result.err(
      skillsRefused("The harness could not read every skill it found."),
    );
  }
  const allowed = new Set(
    await Promise.all(
      folders.map(async ({ path: folder }) => realSkillFile(folder)),
    ),
  );
  allowed.delete(null);
  const skills = parsed.output.data.flatMap((entry) => entry.skills);
  const kept = await Promise.all(
    skills.map(
      async ({ path: skillPath, scope }) =>
        scope === SYSTEM_SKILL_SCOPE ||
        allowed.has(await realPathOf(skillPath)),
    ),
  );
  return Result.ok([
    ...new Set(
      skills.flatMap(({ path: skillPath }, index) =>
        kept[index] === true ? [] : [skillPath],
      ),
    ),
  ]);
};

/**
 * The browser tools, registered twice. Code mode runs a tool as a nested
 * call of a script and yields the script while the call waits, so a step
 * waiting on the member would go on after the model wrote its answer. The
 * steps that may ask (`BROWSER_TOOLS_THAT_MAY_ASK`) are therefore offered
 * only as plain calls, from a direct-only registration that code mode and
 * tool search never see; the rest stay scriptable. A step the member must
 * allow waits for the answer (`MEMBER_WAIT_CALL_TIMEOUT_SECONDS`).
 */
const browserServers = (browser: NonNullable<HarnessTurnInput["browser"]>) => {
  const server = {
    url: browser.url,
    http_headers: { Authorization: `Bearer ${browser.token}` },
    default_tools_approval_mode: "approve",
    tool_timeout_sec: MEMBER_WAIT_CALL_TIMEOUT_SECONDS,
  };
  return {
    [`mcp_servers.${browser.serverName}`]: {
      ...server,
      disabled_tools: BROWSER_TOOLS_THAT_MAY_ASK,
    },
    [`mcp_servers.${directOnlyServerName(browser.serverName)}`]: {
      ...server,
      enabled_tools: BROWSER_TOOLS_THAT_MAY_ASK,
      omit_tools_from: ["code_mode", "deferred"],
    },
  };
};

// Profile keys support globs. Never interpret a literal folder as a pattern.
export const unsupportedProfilePath = (entry: string) =>
  !path.isAbsolute(entry) || /[*?{}[\]]/u.test(entry);

const profileUnavailable = () =>
  new HarnessStartError({
    reason: "sandbox_unavailable",
    message: "Codex could not confirm the file permissions for this run.",
  });

/**
 * Git for a run that cannot read the member's home: it would stop at a global
 * config it may not open. It gets the member's name and e-mail alone; aliases,
 * signing and credential helpers can hold secrets or need unreadable files, so
 * they are left out, and a commit is unsigned even when that config asks for
 * signing. A repository's own settings still win. Without an identity git
 * refuses to commit rather than make one up from the account and host names.
 */
const gitEnvironment = (gitConfig: GitConfigFolder | null) => ({
  "shell_environment_policy.set.GIT_CONFIG_GLOBAL":
    gitConfig?.file ?? "/dev/null",
  "shell_environment_policy.set.GIT_CONFIG_COUNT": "1",
  "shell_environment_policy.set.GIT_CONFIG_KEY_0": "user.useConfigOnly",
  "shell_environment_policy.set.GIT_CONFIG_VALUE_0": "true",
});

/** So a commit left unsigned is never a surprise to the member. */
const GIT_INSTRUCTIONS =
  "Of the member's global git settings, git in your commands has at most their name and email, so commits are not signed. Say so if they expect signed commits.";

// A unique name keeps home and project settings out of this profile. Only
// the run's workspace and package cache reopen for writes under desktop data.
const filePermissions = (
  input: HarnessTurnInput,
  network: boolean,
  gitConfig: GitConfigFolder | null,
) => {
  const workspace = path.resolve(input.workspaceDir);
  const cache = path.resolve(input.cacheDir);
  const needed = [
    // Native document tools load fonts and appearance resources even in
    // headless conversions. Keep these system resources read-only.
    ...(process.platform === "darwin"
      ? [
          "/System/Library/Fonts",
          "/System/Library/CoreServices/SystemAppearance.bundle",
        ]
      : []),
    ...input.toolPath,
    ...input.skillFolders.map((skill) => skill.path),
  ];
  const { deny, allow } = sandboxReads({
    unreadable: input.unreadablePaths,
    workspace,
    cache,
    needed,
  });
  const writable = [workspace, cache];
  if (
    [
      ...writable,
      ...needed,
      ...input.unreadablePaths,
      ...(gitConfig === null ? [] : [gitConfig.folder]),
    ].some(unsupportedProfilePath) ||
    writable.some((root) => deny.some((entry) => isPathInside(root, entry)))
  ) {
    return Result.err(profileUnavailable());
  }
  const readable = needed
    .map((entry) => path.resolve(entry))
    .filter(
      (folder) =>
        allow.includes(folder) ||
        !deny.some(
          (root) => isPathInside(root, folder) || isPathInside(folder, root),
        ),
    );
  const filesystem = Object.fromEntries([
    [":minimal", "read"] as const,
    ...deny.map((entry) => [entry, "deny"] as const),
    ...readable.map((entry) => [entry, "read"] as const),
    ...writable.map((entry) => [entry, "write"] as const),
    ...(gitConfig === null ? [] : [[gitConfig.folder, "read"] as const]),
  ]);
  const permissions = `stella-${crypto.randomUUID()}`;
  return Result.ok({
    permissions,
    config: {
      // Scratch files belong to this chat. Leave the host's shared temp
      // directories outside the profile and the app server's own env intact.
      "shell_environment_policy.set.TMPDIR": cache,
      "shell_environment_policy.set.TMP": cache,
      "shell_environment_policy.set.TEMP": cache,
      ...gitEnvironment(gitConfig),
      [`permissions.${permissions}`]: {
        filesystem,
        network: { enabled: network },
      },
    },
  });
};

/** A folder and every folder above it, up to the root. */
const withFoldersAbove = (folder: string): string[] => {
  const above = path.dirname(folder);
  return above === folder ? [folder] : [folder, ...withFoldersAbove(above)];
};

/** Codex looks a folder up by its path, on Windows with ASCII letters folded. */
const folderKey = (folder: string) =>
  process.platform === "win32"
    ? folder.replaceAll(/[A-Z]/gu, (letter) => letter.toLowerCase())
    : folder;

/**
 * A run takes its settings from stella alone: none from the folder it works
 * in, as with Claude Code. Codex reads `.codex` in that folder and in those
 * above it, up to the project's root, unless each is named here; an unnamed
 * folder follows what the home has recorded, which this overrides. Codex
 * looks up the path it was given and the one it resolves to, so both are
 * named, and a run whose folder cannot be resolved does not start.
 */
const runFolderTrust = async (
  workspaceDir: string,
): Promise<Result<CodexFolderTrust, HarnessStartError>> => {
  const given = path.resolve(workspaceDir);
  const real = await realPathOf(given);
  if (real === null) {
    return Result.err(
      new HarnessStartError({
        reason: "start_rejected",
        message: "The run's folder could not be read.",
      }),
    );
  }
  return Result.ok(
    Object.fromEntries(
      [given, real]
        .flatMap(withFoldersAbove)
        .map((folder) => [folderKey(folder), { trust_level: "untrusted" }]),
    ),
  );
};

const threadParams = (
  input: HarnessTurnInput,
  {
    disabledSkills,
    projects,
    gitConfig,
  }: {
    disabledSkills: readonly string[];
    projects: CodexFolderTrust;
    gitConfig: GitConfigFolder | null;
  },
): Result<ThreadAsk, HarnessStartError> => {
  if (
    !MCP_SERVER_NAME.test(input.mcp.serverName) ||
    (input.browser !== null && !MCP_SERVER_NAME.test(input.browser.serverName))
  ) {
    panic("Codex adapter: the MCP server name must be a bare TOML key");
  }
  if (!path.isAbsolute(input.cacheDir)) {
    panic("Codex adapter: the cache directory must be an absolute path");
  }
  const { approvals } = input.policy;
  // `startTurn` refuses any other mode before a thread is asked for.
  const level = isCodexApprovalMode(approvals)
    ? CODEX_LEVEL[approvals]
    : panic("Codex adapter: the turn's approval mode is not a Codex one");
  const network = NETWORK_ACCESS[input.policy.network] && level.networkAccess;
  const profile =
    input.unreadablePaths.length > 0
      ? filePermissions(input, network, gitConfig)
      : null;
  if (profile && Result.isError(profile)) {
    return profile;
  }
  const settings: CodexThreadSettings = {
    model: input.model,
    cwd: input.workspaceDir,
    approvalPolicy: level.approvalPolicy,
    approvalsReviewer: CODEX_APPROVALS_REVIEWER,
    ...(profile
      ? { permissions: profile.value.permissions }
      : { sandbox: SANDBOX_MODE[input.policy.fs] }),
    developerInstructions: profile
      ? `${input.instructions}\n\n${GIT_INSTRUCTIONS}`
      : input.instructions,
    config: {
      projects,
      // Codex's own web search: live rather than from its cached index where
      // the level runs it without asking, held to its index where only the
      // member's permission does, and off where a search would need the
      // member's approval.
      web_search: WEB_SEARCH_MODE[webSearchOf("codex", input.policy)],
      ...(profile
        ? profile.value.config
        : {
            "sandbox_workspace_write.network_access": network,
            "sandbox_workspace_write.writable_roots": [input.cacheDir],
            "sandbox_workspace_write.exclude_tmpdir_env_var": false,
            "sandbox_workspace_write.exclude_slash_tmp": false,
          }),
      ...(disabledSkills.length > 0
        ? {
            "skills.config": disabledSkills.map((skillPath) => ({
              path: skillPath,
              enabled: false,
            })),
          }
        : {}),
      // Only stella's server is overridden; others in the home survive. The
      // token travels over stdio, never on the command line.
      [`mcp_servers.${input.mcp.serverName}`]: {
        url: input.mcp.url,
        http_headers: { Authorization: `Bearer ${input.mcp.token}` },
        default_tools_approval_mode:
          STELLA_TOOLS_APPROVAL_MODE[
            CHAT_LOCAL_RUN_STELLA_WRITES_BY_HARNESS.codex[
              input.policy.approvals
            ]
          ],
      },
      // The extension holds the browser to its own policy: the origin
      // policy, containment, budgets and the sign-in handoff.
      ...(input.browser === null ? {} : browserServers(input.browser)),
    },
  };
  return Result.ok({
    settings,
    asked: askedOf(settings, {
      networkAccess: network,
      writableFolders: [input.workspaceDir, input.cacheDir],
      // A profile leaves them out: scratch files go to the chat's cache.
      temporaryFolders: profile === null,
    }),
  });
};

/** A thread's settings, and what Codex's report of it is compared with. */
type ThreadAsk = {
  settings: CodexThreadSettings;
  asked: CodexPermissionsAsked;
};

const askedOf = (
  settings: CodexThreadSettings,
  opened: Pick<
    CodexPermissionsAsked,
    "networkAccess" | "temporaryFolders" | "writableFolders"
  >,
): CodexPermissionsAsked => ({
  approvalPolicy: settings.approvalPolicy,
  sandbox: settings.sandbox ?? null,
  permissions: settings.permissions ?? null,
  ...opened,
});

export const permissionsNotKept = () =>
  new HarnessStartError({
    reason: "sandbox_unavailable",
    message: "Codex did not keep to the permissions chosen for this run.",
  });

type ThreadRequestFailure = {
  reason: "rejected" | "other";
  message: string;
  /** The request was refused with the approval policy and without it. */
  policyRefused: boolean;
};

type ThreadAnswer = {
  raw: unknown;
  /** Codex refused the approval policy by name, and this is without it. */
  unnamed: boolean;
};

/**
 * Send a thread request, and once more without the approval policy if Codex
 * refuses it: a release that no longer takes the policy by name may still run
 * at it, which its answer says. `isAnswer` tells a refusal that is about the
 * session, not the settings, and is not asked again.
 */
const requestThread = async (
  send: (
    settings: CodexThreadRequest,
  ) => ReturnType<AppServerClient["request"]>,
  settings: CodexThreadSettings,
  isAnswer: (message: string) => boolean = () => false,
): Promise<Result<ThreadAnswer, ThreadRequestFailure>> => {
  const named = await send(settings);
  if (Result.isOk(named)) {
    return Result.ok({ raw: named.value, unnamed: false });
  }
  const { reason, message } = named.error;
  if (reason !== "rejected" || isAnswer(message)) {
    return Result.err({
      reason: reason === "rejected" ? "rejected" : "other",
      message,
      policyRefused: false,
    });
  }
  const { approvalPolicy: _refused, ...unnamedSettings } = settings;
  const unnamed = await send(unnamedSettings);
  if (Result.isOk(unnamed)) {
    return Result.ok({ raw: unnamed.value, unnamed: true });
  }
  return Result.err({
    reason: unnamed.error.reason === "rejected" ? "rejected" : "other",
    message: unnamed.error.message,
    // The same words both times: the refusal is about something else.
    policyRefused:
      unnamed.error.reason === "rejected" && unnamed.error.message !== message,
  });
};

type OpenedAt =
  | { status: "kept"; threadId: string }
  | { status: "malformed" | "profile_missing" | "not_kept" };

/** The thread an answer opened, if Codex runs it at what was asked. */
const openedAt = (raw: unknown, asked: CodexPermissionsAsked): OpenedAt => {
  const parsed = v.safeParse(ThreadResponseSchema, raw);
  if (!parsed.success) {
    return { status: "malformed" };
  }
  if (!keepsProfile(parsed.output.activePermissionProfile, asked.permissions)) {
    return { status: "profile_missing" };
  }
  return keepsPermissions(parsed.output, asked)
    ? { status: "kept", threadId: parsed.output.thread.id }
    : { status: "not_kept" };
};

type OpenedThread = {
  threadId: string;
  continuation: HarnessContinuation;
  asked: CodexPermissionsAsked;
};

const startThread = async (
  client: AppServerClient,
  { settings, asked }: ThreadAsk,
  continuation: HarnessContinuation,
): Promise<Result<OpenedThread, HarnessStartError>> => {
  const started = await requestThread(
    async (params) => await client.request("thread/start", params),
    settings,
  );
  if (Result.isError(started)) {
    if (started.error.policyRefused) {
      return Result.err(permissionsNotKept());
    }
    return Result.err(
      settings.permissions === undefined
        ? new HarnessStartError({
            reason: "start_rejected",
            message: readableCodexMessage(started.error.message),
          })
        : profileUnavailable(),
    );
  }
  const opened = openedAt(started.value.raw, asked);
  switch (opened.status) {
    case "kept":
      return Result.ok({ threadId: opened.threadId, continuation, asked });
    case "not_kept":
      return Result.err(permissionsNotKept());
    case "profile_missing":
      return Result.err(profileUnavailable());
    case "malformed":
      return Result.err(
        settings.permissions === undefined
          ? new HarnessStartError({
              reason: "start_rejected",
              message:
                "The harness answered thread/start with an unexpected shape.",
            })
          : profileUnavailable(),
      );
    default:
      opened satisfies never;
      return panic("Unknown thread answer");
  }
};

/**
 * A completion's thread: Codex answers once with nothing to act on. Commands
 * run read-only with no network, and `never` turns any request to leave that
 * sandbox into a refusal rather than a question nobody would answer; web
 * search is off and no MCP server is added, so the model is all it reaches.
 */
const completionThreadParams = (
  input: HarnessCompletionInput,
  projects: CodexFolderTrust,
): ThreadAsk => {
  const settings: CodexThreadSettings = {
    model: input.model,
    cwd: input.workspaceDir,
    approvalPolicy: "never",
    approvalsReviewer: CODEX_APPROVALS_REVIEWER,
    sandbox: "read-only",
    developerInstructions: input.instructions,
    config: { projects, web_search: WEB_SEARCH_MODE.off },
  };
  return {
    settings,
    asked: askedOf(settings, {
      networkAccess: false,
      writableFolders: [],
      temporaryFolders: false,
    }),
  };
};

/** Open a fresh thread for a completion. */
export const openCompletionThread = async (
  client: AppServerClient,
  input: HarnessCompletionInput,
): Promise<Result<OpenedThread, HarnessStartError>> => {
  const projects = await runFolderTrust(input.workspaceDir);
  if (Result.isError(projects)) {
    return Result.err(projects.error);
  }
  return await startThread(
    client,
    completionThreadParams(input, projects.value),
    { type: "fresh" },
  );
};

/** How a turn's thread carries on a session Codex already holds. */
type Reopening = {
  method: "thread/resume" | "thread/fork";
  threadId: string;
  /** What the method takes beside the thread and its settings. */
  params: { readonly lastTurnId?: string };
  /** What the turn reports once the method answered. */
  opened: HarnessContinuation;
};

/**
 * Reopen a stored thread: resume it, or fork it into a new one. Both load
 * the thread from its rollout with this turn's settings, never the stored
 * ones, and an archived thread is unarchived first. A refusal starts a new
 * thread and says why, so the turn falls back to the transcript visibly,
 * except for a thread another Codex process holds open. So does a thread that
 * opened only without the approval policy and kept the wider one it was
 * stored with.
 */
const reopenThread = async (
  client: AppServerClient,
  ask: ThreadAsk,
  { method, threadId, params: extra, opened }: Reopening,
): Promise<Result<OpenedThread, HarnessStartError>> => {
  const { settings, asked } = ask;
  const reopen = async () =>
    await requestThread(
      async (params) =>
        await client.request(method, {
          threadId,
          ...extra,
          excludeTurns: true,
          ...params,
        }),
      settings,
      (message) =>
        ARCHIVED.test(message) ||
        ACTIVE_WRITER.test(message) ||
        SESSION_MISSING.test(message),
    );
  let reopened = await reopen();
  if (Result.isError(reopened) && ARCHIVED.test(reopened.error.message)) {
    const unarchived = await client.request("thread/unarchive", { threadId });
    if (Result.isOk(unarchived)) {
      reopened = await reopen();
    }
  }
  if (Result.isOk(reopened)) {
    const at = openedAt(reopened.value.raw, asked);
    switch (at.status) {
      case "kept":
        return Result.ok({
          threadId: at.threadId,
          continuation: opened,
          asked,
        });
      case "not_kept":
        return reopened.value.unnamed
          ? startThread(client, ask, {
              type: "resume_unavailable",
              reason: "resume_rejected",
              message:
                "Codex reopened the session at other permissions than chosen.",
            })
          : Result.err(permissionsNotKept());
      case "profile_missing":
        return Result.err(profileUnavailable());
      case "malformed":
        return Result.err(
          settings.permissions === undefined
            ? new HarnessStartError({
                reason: "protocol_violation",
                message: `The harness answered ${method} with an unexpected shape.`,
              })
            : profileUnavailable(),
        );
      default:
        at satisfies never;
        return panic("Unknown thread answer");
    }
  }
  // Only a refusal falls back to a new session: a closed or silent harness
  // cannot start one either.
  if (reopened.error.reason !== "rejected") {
    return Result.err(
      new HarnessStartError({
        reason: "harness_unavailable",
        message: reopened.error.message,
      }),
    );
  }
  // The session is intact, only open elsewhere: a new thread would leave it
  // behind for a copy.
  if (ACTIVE_WRITER.test(reopened.error.message)) {
    return Result.err(
      new HarnessStartError({
        reason: "start_rejected",
        message:
          "This Codex session is open in another Codex window (the Codex app, the command line or an editor). Close it there, then send the message again.",
      }),
    );
  }
  return startThread(client, ask, {
    type: "resume_unavailable",
    reason: SESSION_MISSING.test(reopened.error.message)
      ? "session_not_found"
      : "resume_rejected",
    message: readableCodexMessage(reopened.error.message),
  });
};

export const openThread = async (
  client: AppServerClient,
  input: HarnessTurnInput,
  gitConfig: GitConfigFolder | null,
): Promise<Result<OpenedThread, HarnessStartError>> => {
  const disabledSkills = await establishSkills(client, input);
  if (Result.isError(disabledSkills)) {
    return disabledSkills;
  }
  const projects = await runFolderTrust(input.workspaceDir);
  if (Result.isError(projects)) {
    return Result.err(projects.error);
  }
  const ask = threadParams(input, {
    disabledSkills: disabledSkills.value,
    projects: projects.value,
    gitConfig,
  });
  if (Result.isError(ask)) {
    return Result.err(ask.error);
  }
  const params = ask.value;
  const { continuation } = input;
  switch (continuation.type) {
    case "fresh":
      return startThread(client, params, { type: "fresh" });
    case "lost":
      return startThread(
        client,
        params,
        lostSessionContinuation(continuation.reason),
      );
    case "resume":
      return reopenThread(client, params, {
        method: "thread/resume",
        threadId: continuation.sessionId,
        params: {},
        opened: { type: "resumed" },
      });
    case "fork":
      // Through the boundary turn, inclusive; the source thread stays as
      // it was.
      return reopenThread(client, params, {
        method: "thread/fork",
        threadId: continuation.sessionId,
        params: { lastTurnId: continuation.boundary },
        opened: { type: "forked" },
      });
    case "live":
      return panic("Codex adapter: a live turn continues in its own process");
    default:
      continuation satisfies never;
      return panic("Unknown continuation request");
  }
};
