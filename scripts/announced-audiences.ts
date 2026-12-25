// Whom the API tells that a resource changed, read from its own calls.
//
// A read scoped to a matter hears the matter's events through `resources` and
// the organization's (or the person's own) through `organizationReads`. A
// type named in the list its events never come by leaves the read as old as no
// name at all.
import { panic } from "better-result";

import { pushEach } from "@stll/collections";

import { type Node, walk } from "../packages/scripts/src/syntax-tree";
import {
  API,
  type ApiModules,
  calleeName,
  type SourceText,
} from "./handler-modules";

/** `wider`: the organization, or one person in it. */
export type Audience = "matter" | "wider";

/** By resource type as the event carries it. */
export type AnnouncedAudiences = ReadonlyMap<string, ReadonlySet<Audience>>;

const ANNOUNCERS: ReadonlyMap<string, Audience> = new Map([
  ["broadcast", "matter"],
  ["broadcastWorkspaceResourceUpdated", "matter"],
  ["broadcastWorkspaceResourceDeleted", "matter"],
  ["broadcastWorkspaceResourceChanges", "matter"],
  ["broadcastWorkspaceResourceSetUpdated", "matter"],
  ["workspaceResourceSetUpdates", "matter"],
  ["broadcastToOrganization", "wider"],
  ["broadcastToUser", "wider"],
  ["broadcastOrganizationResourceSetUpdated", "wider"],
  ["broadcastUserResourceSetUpdated", "wider"],
  ["organizationResourceSetUpdates", "wider"],
  ["userResourceSetUpdates", "wider"],
]);

/** They hand on the type their caller names; the caller is read instead. */
const RELAYS: ReadonlySet<string> = new Set([
  `${API}lib/resource-realtime.ts`,
  `${API}lib/resource-set-realtime.ts`,
]);

/** Events of their own kind, which refresh no declared read by its type. */
const OTHER_EVENT = /^(?!resource|userResource)\w+RealtimeEvent$/u;

const mentionsAnnouncer = new RegExp(
  `\\b(?:${[...ANNOUNCERS.keys()].join("|")})\\(`,
  "u",
);

type AnnouncedAudiencesOptions = {
  api: ApiModules;
  /** Every module of the API that is no test. */
  files: readonly string[];
  source: SourceText;
};

export const announcedAudiences = ({
  api,
  files,
  source,
}: AnnouncedAudiencesOptions): AnnouncedAudiences => {
  const audiences = new Map<string, Set<Audience>>();
  const unread: string[] = [];

  /** The types an argument names, in place or through a constant. */
  const typesIn = (
    file: string,
    root: Node,
    seen: ReadonlySet<Node> = new Set(),
  ): string[] => {
    const types: string[] = [];
    walk(root, (node) => {
      if (
        node.type === "MemberExpression" &&
        !node.computed &&
        node.object.type === "Identifier" &&
        node.object.name === "RESOURCE_TYPE" &&
        node.property.type === "Identifier"
      ) {
        types.push(node.property.name.toLowerCase());
        return;
      }
      if (node.type !== "Identifier") {
        return;
      }
      const constant = api.lookup(file, node.name);
      if (
        constant?.file.startsWith(API) === true &&
        !seen.has(constant.node) &&
        constant.node.type !== "ArrowFunctionExpression" &&
        constant.node.type !== "FunctionDeclaration"
      ) {
        pushEach(
          types,
          typesIn(
            constant.file,
            constant.node,
            new Set([...seen, constant.node]),
          ),
        );
      }
    });
    return types;
  };

  for (const file of files) {
    if (!mentionsAnnouncer.test(source(file) ?? "")) {
      continue;
    }
    const module = api.moduleOf(file);
    if (module === undefined) {
      continue;
    }
    walk(module.parsed.program, (node) => {
      if (node.type !== "CallExpression") {
        return;
      }
      const name = calleeName(node.callee);
      const audience = name === undefined ? undefined : ANNOUNCERS.get(name);
      if (audience === undefined) {
        return;
      }
      const types = node.arguments.flatMap((argument) =>
        typesIn(file, argument),
      );
      for (const type of types) {
        audiences.set(
          type,
          new Set([...(audiences.get(type) ?? []), audience]),
        );
      }
      const event = node.arguments.at(-1);
      const isOtherEvent =
        event?.type === "ObjectExpression" ||
        (event?.type === "CallExpression" &&
          OTHER_EVENT.test(calleeName(event.callee) ?? ""));
      if (types.length === 0 && !isOtherEvent && !RELAYS.has(file)) {
        unread.push(`${file}: ${name ?? ""}`);
      }
    });
  }
  if (unread.length > 0) {
    panic(`Name the resource type where it is announced: ${unread.join(", ")}`);
  }
  return audiences;
};
