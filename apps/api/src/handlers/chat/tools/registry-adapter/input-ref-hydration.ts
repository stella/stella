import { panic, Result } from "better-result";

import {
  MCP_ALIAS_ARRAY_ITEMS,
  MCP_LIST_IDS_INPUT,
  mcpDeprecatedAliasesFor,
  mcpDeprecatedSingleReadFor,
  resolveDeprecatedInputAliases,
} from "@stll/api-contract/mcp-deprecated-aliases";

import type {
  ChatRefRegistry,
  EntityTarget,
} from "@/api/lib/chat/ref-registry";
import type {
  ChatEntityRefContext,
  ChatRefInputState,
  ChatUnresolvedInputRefContext,
} from "@/api/lib/chat/ref-token";
import { isRecord } from "@/api/lib/type-guards";

import { mapInputRefLeaves } from "./input-ref-path";
import { NATIVE_CHAT_REF_POLICY } from "./native-chat-ref-policy";
import type { InputRefParam, RegistryRefFieldMapEntry } from "./ref-field-map";
import {
  READ_TOOL_REF_FIELD_MAP,
  WRITE_TOOL_REF_FIELD_MAP,
} from "./ref-field-map";

/**
 * Ingress counterpart to `dehydrateRefs`, for a persisted tool call replayed on
 * a later turn.
 *
 * A turn's refs are minted per turn, so an assistant tool call is persisted
 * with successful input refs resolved to real ids (`resolveAssistantMessageRefs`).
 * Unknown refs retain their model token and are declared in `refContext`.
 * Replaying the row therefore re-mints only resolved refs; a failed call stays
 * failed instead of turning its unknown token into an invented resource id.
 *
 * Generic value hydration only rewrites canonical links. Tool-call input ids
 * are mediated through the declared map that also drives dehydration, so
 * external payload keys cannot acquire ref semantics by coincidence and the
 * two directions cannot drift.
 */

/**
 * A list tool's earlier id input holds a ref of the kind its `ids` holds. A
 * call made through it is stored and replayed as the model made it, so the
 * ref is resolved and hydrated where the model wrote it.
 */
const withEarlierIdInputRef = (
  toolName: string,
  inputRefs: readonly InputRefParam[],
): readonly InputRefParam[] => {
  const earlierId = mcpDeprecatedSingleReadFor(toolName)?.old;
  const idsRef = inputRefs.find(
    ({ param }) => param === `${MCP_LIST_IDS_INPUT}[]`,
  );
  return earlierId === undefined || idsRef === undefined
    ? inputRefs
    : [...inputRefs, { kind: idsRef.kind, param: earlierId }];
};

/**
 * Declared input refs per chat-projected registry tool, read and write. Built
 * from the two ref-field maps rather than restated, so a tool whose input refs
 * change is hydrated by the same declaration that dehydrates it.
 */
const buildInputRefsByTool = (): ReadonlyMap<
  string,
  readonly InputRefParam[]
> => {
  const byTool = new Map<string, readonly InputRefParam[]>();
  const entries: [string, RegistryRefFieldMapEntry][] = [
    ...Object.entries(READ_TOOL_REF_FIELD_MAP),
    ...Object.entries(WRITE_TOOL_REF_FIELD_MAP),
  ];
  for (const [toolName, policy] of Object.entries(NATIVE_CHAT_REF_POLICY)) {
    if (policy.inputRefs.length > 0) {
      byTool.set(toolName, policy.inputRefs);
    }
  }
  for (const [toolName, entry] of entries) {
    if (entry.chatProjectable && entry.inputRefs.length > 0) {
      if (byTool.has(toolName)) {
        panic(`Duplicate chat input ref policy: ${toolName}`);
      }
      byTool.set(toolName, withEarlierIdInputRef(toolName, entry.inputRefs));
    }
  }
  return byTool;
};

const INPUT_REFS_BY_TOOL = buildInputRefsByTool();

/**
 * Finding the workspace needed to build an entity ref's key. Most chat write
 * tools that take an entity id also take the id of its matter (`save_task`
 * takes `task_id` and `matter_id`), and that matter param is used when
 * present. A tool without one (`save_playbook`, whose sources span matters)
 * instead looks up each entity's workspace in the context saved with the
 * tool call.
 */
const findMatterWorkspaceId = ({
  input,
  inputRefs,
}: {
  input: Record<string, unknown>;
  inputRefs: readonly InputRefParam[];
}): unknown => {
  for (const { kind, param } of inputRefs) {
    if (kind === "matter" && typeof input[param] === "string") {
      return input[param];
    }
  }
  return undefined;
};

const findEntityWorkspaceId = ({
  contexts,
  entityId,
  matterWorkspaceId,
}: {
  contexts: readonly ChatEntityRefContext[];
  entityId: unknown;
  matterWorkspaceId: unknown;
}): unknown => {
  if (matterWorkspaceId !== undefined) {
    return matterWorkspaceId;
  }
  return contexts.find((context) => context.entity.id === entityId)?.workspace
    .id;
};

export type HydrateRegistryToolInputRefsProps = {
  entityContexts?: readonly ChatEntityRefContext[] | undefined;
  input: unknown;
  inputState: ChatRefInputState;
  refRegistry: ChatRefRegistry;
  toolName: string;
  unresolvedInputRefs?: readonly ChatUnresolvedInputRefContext[] | undefined;
};

export type ResolveRegistryToolInputRefsProps = {
  input: unknown;
  onEntityRefResolved?: ((target: EntityTarget) => void) | undefined;
  onRefUnresolved?:
    | ((
        ref: Pick<ChatUnresolvedInputRefContext, "kind" | "param" | "ref">,
      ) => void)
    | undefined;
  refRegistry: ChatRefRegistry;
  toolName: string;
};

const isKnownRef = ({
  kind,
  ref,
  refRegistry,
}: {
  kind: InputRefParam["kind"];
  ref: string;
  refRegistry: ChatRefRegistry;
}): boolean => {
  switch (kind) {
    case "matter":
      return Result.isOk(refRegistry.resolveMatterRefs([ref]));
    case "entity":
      return Result.isOk(refRegistry.resolveEntityRefTargets([ref]));
    case "property":
      return Result.isOk(refRegistry.resolvePropertyRefs([ref]));
    case "contact":
      return Result.isOk(refRegistry.resolveContactRefs([ref]));
    default:
      kind satisfies never;
      return panic(`Unhandled kind: ${String(kind)}`);
  }
};

/**
 * Persistence-side inverse of `hydrateRegistryToolInputRefs`. Only parameters
 * declared by the registry tool's input-ref policy are resolved; every other
 * opaque value remains untouched even when its text equals a minted ref.
 */
export const resolveRegistryToolInputRefs = ({
  input,
  onEntityRefResolved,
  onRefUnresolved,
  refRegistry,
  toolName,
}: ResolveRegistryToolInputRefsProps): unknown => {
  const inputRefs = INPUT_REFS_BY_TOOL.get(toolName);
  if (inputRefs === undefined || !isRecord(input)) {
    return input;
  }

  let resolved = input;
  for (const { kind, param } of inputRefs) {
    resolved = mapInputRefLeaves({
      input: resolved,
      path: param,
      mapLeaf: (value, location) => {
        if (
          typeof value === "string" &&
          !isKnownRef({ kind, ref: value, refRegistry })
        ) {
          onRefUnresolved?.({ kind, param: location, ref: value });
          return value;
        }
        if (
          kind === "entity" &&
          typeof value === "string" &&
          onEntityRefResolved !== undefined
        ) {
          const target = refRegistry.resolveEntityRefTargets([value]);
          if (Result.isOk(target)) {
            const firstTarget = target.value.at(0);
            if (firstTarget !== undefined) {
              onEntityRefResolved(firstTarget);
            }
          }
        }
        return refRegistry.resolveRefId({ kind, value });
      },
    });
  }
  return resolved;
};

/** An alias row's input location in the ref path syntax, `items[].document_id`. */
const aliasLocation = (within: readonly string[], name: string): string => {
  let path = "";
  for (const segment of [...within, name]) {
    if (segment === MCP_ALIAS_ARRAY_ITEMS || path === "") {
      path = `${path}${segment}`;
    } else {
      path = `${path}.${segment}`;
    }
  }
  return path;
};

/**
 * A stored value's location under the input name it has now. A location
 * recorded before an input was renamed names the earlier input, and the
 * value it describes is read under the current one.
 */
const currentInputLocation = (toolName: string, location: string): string => {
  const pattern = location.replaceAll(/\[\d+\]/gu, () => MCP_ALIAS_ARRAY_ITEMS);
  const alias = mcpDeprecatedAliasesFor(toolName, "input").find(
    ({ old, within }) => aliasLocation(within, old) === pattern,
  );
  return alias === undefined
    ? location
    : `${location.slice(0, -alias.old.length)}${alias.new}`;
};

/**
 * The stored arguments with each renamed input under its current name, by the
 * rule the MCP path applies. A list tool's earlier id input is no renamed
 * input: it stands for `ids` with `detail: "full"`, which only the tool's
 * execution reads it as. The model's call keeps it where the model wrote it,
 * so every later request replays the call byte for byte.
 */
const withCurrentInputNames = (
  toolName: string,
  input: Record<string, unknown>,
): ReturnType<typeof resolveDeprecatedInputAliases> => {
  const earlierId = mcpDeprecatedSingleReadFor(toolName)?.old;
  if (earlierId === undefined || !Object.hasOwn(input, earlierId)) {
    return resolveDeprecatedInputAliases(toolName, input);
  }
  const current = resolveDeprecatedInputAliases(
    toolName,
    Object.fromEntries(
      Object.entries(input).filter(([key]) => key !== earlierId),
    ),
  );
  if (!current.ok) {
    return current;
  }
  const renamed = current.value;
  // Each key where the model wrote it; a renamed one after them, as the
  // rename itself places it.
  const keys = new Set([...Object.keys(input), ...Object.keys(renamed)]);
  return {
    ok: true,
    value: Object.fromEntries(
      [...keys].flatMap((key) => {
        if (key === earlierId) {
          return [[key, input[key]]];
        }
        return Object.hasOwn(renamed, key) ? [[key, renamed[key]]] : [];
      }),
    ),
  };
};

export const hydrateRegistryToolInputRefs = ({
  entityContexts = [],
  input,
  inputState,
  refRegistry,
  toolName,
  unresolvedInputRefs = [],
}: HydrateRegistryToolInputRefsProps): unknown => {
  if (!isRecord(input)) {
    return input;
  }
  // A call stored before an input was renamed carries the name it was made
  // with. It is read under the current name, by the rule the MCP path
  // applies, so its refs are found where they are declared now; a call that
  // states both names with different values stays as stored.
  const current = withCurrentInputNames(toolName, input);
  const named = current.ok ? current.value : input;
  const inputRefs = INPUT_REFS_BY_TOOL.get(toolName);
  if (inputRefs === undefined) {
    return named;
  }
  // The unresolved refs stored with that call name its locations the same
  // way, so they are moved with the values they describe.
  const unresolvedAtCurrentNames = current.ok
    ? unresolvedInputRefs.map((context) => ({
        ...context,
        param: currentInputLocation(toolName, context.param),
      }))
    : unresolvedInputRefs;

  const matterWorkspaceId = findMatterWorkspaceId({ input: named, inputRefs });
  let hydrated = named;
  for (const { kind, param } of inputRefs) {
    hydrated = mapInputRefLeaves({
      input: hydrated,
      path: param,
      mapLeaf: (value, location) => {
        const unresolvedInputRef = unresolvedAtCurrentNames.find(
          (context) => context.param === location,
        );
        if (unresolvedInputRef !== undefined) {
          if (
            unresolvedInputRef.kind !== kind ||
            unresolvedInputRef.ref !== value
          ) {
            panic(
              "Stored unresolved chat reference context does not match input",
            );
          }
          return value;
        }
        return refRegistry.hydrateRefId({
          inputState,
          kind,
          value,
          workspaceId:
            kind === "entity"
              ? findEntityWorkspaceId({
                  contexts: entityContexts,
                  entityId: value,
                  matterWorkspaceId,
                })
              : matterWorkspaceId,
        });
      },
    });
  }
  return hydrated;
};
