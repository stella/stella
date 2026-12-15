// The package names in a Bun package path: a nested bun.lock key
// (`mailauth/joi`) or a nested `resolutions` key
// (`@tanstack/router-core/seroval-plugins`). `/` separates packages and also
// sits inside a scoped name, so a path is parsed before it is compared:
// `example` must never alias `@vendor/example`.
//
// No third-party imports: the resolution guard and its autofix run with
// `bun --no-install` on a checkout that has no node_modules.

/** The package names in a Bun package path, outermost first. */
export const bunPackagePath = (path: string): string[] => {
  const names: string[] = [];
  // Empty parts first, so a doubled slash cannot split a scope from its name.
  const parts = path.split("/").filter((part) => part !== "");
  for (let index = 0; index < parts.length; index += 1) {
    const part = parts[index];
    if (part === undefined) {
      continue;
    }
    if (part.startsWith("@")) {
      const name = parts[index + 1];
      if (name !== undefined) {
        names.push(`${part}/${name}`);
      }
      index += 1;
    } else {
      names.push(part);
    }
  }
  return names;
};

/** Whether `path` ends with every package of `suffix`, in order. */
export const bunPackagePathEndsWith = (
  path: readonly string[],
  suffix: readonly string[],
): boolean =>
  suffix.length > 0 &&
  suffix.length <= path.length &&
  suffix.every(
    (name, index) => path[path.length - suffix.length + index] === name,
  );
