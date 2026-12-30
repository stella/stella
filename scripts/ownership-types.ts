// A file the rule accepts besides the owner itself. `path` is a
// repo-relative file path, or a directory prefix ending in "/".
export type AllowedFile = {
  readonly path: string;
  readonly reason: string;
};

export type OwnershipEnforcement =
  | { readonly kind: "none" }
  | {
      readonly kind: "custom-rule";
      readonly rule: string;
      readonly reason: string;
    }
  | {
      readonly kind: "literal-pattern";
      readonly pattern: string;
      readonly within?: readonly string[];
      readonly rollout?: string;
      readonly allowed: readonly AllowedFile[];
    }
  | {
      readonly kind: "status-set";
      readonly columns: Readonly<Record<string, readonly string[]>>;
      readonly allowed: readonly AllowedFile[];
    }
  | {
      readonly kind: "import";
      readonly specifiers: readonly string[];
      // When set, only an import of one of these bindings (or a namespace
      // import, which reaches all of them) is confined; the specifiers'
      // other exports stay open. For a package whose entry points also
      // carry unrelated exports.
      readonly names?: readonly string[];
      // Subpaths of a confined package that any file may import.
      readonly open?: readonly string[];
      readonly within?: readonly string[];
      readonly rollout?: string;
      readonly allowed: readonly AllowedFile[];
    }
  | {
      readonly kind: "global-member";
      readonly object: string;
      // The member chain below `object`, e.g. `["clipboard", "writeText"]`
      // for `navigator.clipboard.writeText`. A sibling member of the same
      // object is a different capability and is not matched.
      readonly path: readonly string[];
      readonly allowed: readonly AllowedFile[];
    }
  | {
      readonly kind: "member-call";
      // A call of this method on any receiver. The name alone is common, so
      // the rule applies only under the `within` path prefixes.
      readonly method: string;
      // Narrows it to receivers whose last name this is, for a method name
      // other objects under `within` have too.
      readonly on?: string;
      readonly within: readonly string[];
      readonly allowed: readonly AllowedFile[];
    }
  | {
      readonly kind: "function-call";
      readonly name: string;
      readonly within: readonly string[];
      readonly allowed: readonly AllowedFile[];
    }
  | {
      readonly kind: "table-column-read";
      readonly specifiers: readonly string[];
      readonly table: string;
      readonly columns: readonly string[];
      readonly allowed: readonly AllowedFile[];
    }
  | {
      // An insert, update or conflict set that names one of the columns: a
      // column group that must change together, written by one owner.
      readonly kind: "table-column-write";
      readonly specifiers: readonly string[];
      readonly table: string;
      readonly columns: readonly string[];
      readonly allowed: readonly AllowedFile[];
    }
  | {
      // An update or conflict set that names, or may name, one of the columns:
      // any writer inserts the row, one owner changes the column afterwards.
      readonly kind: "table-column-update";
      readonly specifiers: readonly string[];
      readonly table: string;
      readonly columns: readonly string[];
      readonly allowed: readonly AllowedFile[];
    }
  | {
      // A query-builder `.delete(T)` of the table: removing its rows.
      readonly kind: "table-delete";
      readonly specifiers: readonly string[];
      readonly table: string;
      readonly allowed: readonly AllowedFile[];
    };

export type OwnershipEntry = {
  readonly id: string;
  readonly group?: "root-connection";
  readonly capability: string;
  readonly owner: readonly string[];
  readonly summary: string | (() => string);
  readonly enforcement: OwnershipEnforcement;
};
