// Whether a query reads people only to name them, or to check that they still
// belong to the organization, beside what it lists.
//
// Such a read selects no more than who a person is, and meets them by an id
// another row holds. A query that lists people, reads a role, or uses the
// table in a way this cannot follow is a read of people like any other.
import { type Node, walk } from "../packages/scripts/src/syntax-tree";
import { calleeName, NO_READ_CALLEES, unwrap } from "./handler-modules";

/** The tables of people, with the columns that say who somebody is. */
export const PERSON_COLUMNS: ReadonlyMap<string, ReadonlySet<string>> = new Map(
  [
    ["user", new Set(["id", "name", "image", "email", "deletedAt"])],
    ["member", new Set(["id", "userId", "organizationId"])],
  ],
);
/** The column of each by which another row names a person. */
const PERSON_ID: ReadonlyMap<string, string> = new Map([
  ["user", "id"],
  ["member", "userId"],
]);
/** A query that starts from one of these lists the people in it. */
const MEMBERSHIPS = new Set(["member", "user", "workspaceMembers"]);
const JOINS = new Set(["innerJoin", "leftJoin"]);
const LOOKUPS = new Set(["eq", "inArray"]);

/** The calls chained onto one another, innermost first. */
const chainOf = (last: Node): { method: string; args: readonly Node[] }[] => {
  const node = unwrap(last);
  if (node.type !== "CallExpression") {
    return [];
  }
  const callee = unwrap(node.callee);
  const method = calleeName(callee);
  return [
    ...(callee.type === "MemberExpression" ? chainOf(callee.object) : []),
    ...(method === undefined ? [] : [{ method, args: node.arguments }]),
  ];
};

/** The whole chain a call is part of, given the call's ancestors. */
const outermostCall = (call: Node, ancestors: readonly Node[]): Node => {
  let outermost = call;
  let below = call;
  for (const ancestor of ancestors.toReversed()) {
    const goesOn =
      (ancestor.type === "MemberExpression" && ancestor.object === below) ||
      (ancestor.type === "CallExpression" && ancestor.callee === below);
    if (!goesOn) {
      break;
    }
    below = ancestor;
    if (ancestor.type === "CallExpression") {
      outermost = ancestor;
    }
  }
  return outermost;
};

type AttributedPeopleOptions = {
  /** The declaration that holds the queries. */
  root: Node;
  /** The schema table a name of the module stands for. */
  tableOf: (name: string) => string | undefined;
};

type PeopleUses = {
  /** Tables of people whose every use only names or checks somebody. */
  attributed: ReadonlySet<string>;
  /** The first use of each other one that reads more than that. */
  read: ReadonlyMap<string, Node>;
};

/** How the queries under `root` use the tables of people. */
export const attributedPeople = ({
  root,
  tableOf,
}: AttributedPeopleOptions): PeopleUses => {
  const aliases = new Map<string, string>();
  walk(root, (node) => {
    if (node.type !== "VariableDeclarator" || node.id.type !== "Identifier") {
      return;
    }
    const value = node.init && unwrap(node.init);
    const aliased =
      value?.type === "CallExpression" && calleeName(value.callee) === "alias"
        ? value.arguments.at(0)
        : undefined;
    const table =
      aliased?.type === "Identifier" ? tableOf(aliased.name) : undefined;
    if (table !== undefined) {
      aliases.set(node.id.name, table);
    }
  });
  const named = (node: Node | undefined): string | undefined =>
    node?.type === "Identifier"
      ? (aliases.get(node.name) ?? tableOf(node.name))
      : undefined;

  /** Whether a condition asks for people by ids that no other person holds. */
  const isPersonLookup = (node: Node): boolean => {
    if (
      node.type !== "CallExpression" ||
      !LOOKUPS.has(calleeName(node.callee) ?? "")
    ) {
      return false;
    }
    const [column, id] = node.arguments;
    const target = column && unwrap(column);
    const other = id && unwrap(id);
    const table =
      target?.type === "MemberExpression" ? named(target.object) : undefined;
    // `eq(member.userId, user.id)` joins people to people.
    const joinsPeople =
      other?.type === "MemberExpression" &&
      PERSON_ID.has(named(other.object) ?? "");
    return (
      table !== undefined &&
      target !== undefined &&
      PERSON_ID.has(table) &&
      calleeName(target) === PERSON_ID.get(table) &&
      !joinsPeople
    );
  };
  const looksUpPeople = (chain: readonly { args: readonly Node[] }[]) => {
    let found = false;
    const look = (node: Node) => {
      found ||= isPersonLookup(node);
    };
    for (const arg of chain.flatMap(({ args }) => args)) {
      walk(arg, look);
    }
    return found;
  };

  const used = new Set<string>();
  const refused = new Map<string, Node>();
  const isAttribution = (
    table: string,
    node: Node,
    ancestors: readonly Node[],
  ): boolean => {
    const parent = ancestors.at(-1);
    if (parent?.type === "MemberExpression" && parent.object === node) {
      const column = calleeName(parent);
      return (
        column !== undefined && PERSON_COLUMNS.get(table)?.has(column) === true
      );
    }
    if (parent?.type !== "CallExpression" || parent.arguments[0] !== node) {
      return false;
    }
    const method = calleeName(parent.callee);
    if (method === "alias") {
      // Its uses are read under their own name; elsewhere they are unseen.
      const holder = ancestors.at(-2);
      return holder?.type === "VariableDeclarator";
    }
    const chain = chainOf(outermostCall(parent, ancestors.slice(0, -1)));
    const [base] = chain.find((call) => call.method === "from")?.args ?? [];
    if (base === undefined) {
      return false;
    }
    if (method === "from") {
      return looksUpPeople(chain);
    }
    return (
      JOINS.has(method ?? "") &&
      (!MEMBERSHIPS.has(named(base) ?? "") ||
        (PERSON_COLUMNS.has(named(base) ?? "") && looksUpPeople(chain)))
    );
  };
  walk(root, (node, ancestors) => {
    const table = named(node);
    const parent = ancestors.at(-1);
    if (
      table === undefined ||
      !PERSON_COLUMNS.has(table) ||
      // The name of a property, a key or the declaration of an alias.
      (parent?.type === "MemberExpression" &&
        parent.property === node &&
        !parent.computed) ||
      (parent?.type === "Property" &&
        parent.key === node &&
        parent.value !== node) ||
      (parent?.type === "VariableDeclarator" && parent.id === node) ||
      (parent?.type === "CallExpression" &&
        NO_READ_CALLEES.has(calleeName(parent.callee) ?? ""))
    ) {
      return;
    }
    used.add(table);
    if (!refused.has(table) && !isAttribution(table, node, ancestors)) {
      refused.set(table, node);
    }
  });
  return { attributed: used.difference(refused), read: refused };
};
