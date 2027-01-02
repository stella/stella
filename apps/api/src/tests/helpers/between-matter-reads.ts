import type { Transaction } from "@/api/db/types";

/**
 * Lets `change` commit once, after a transaction read a matter's columns and
 * before it reads the items. Wrap every transaction of the copy with `during`;
 * `changes` holds what `change` answered.
 */
export const betweenMatterReads = (change: () => Promise<unknown>) => {
  const columnsRead = Promise.withResolvers<undefined>();
  const changes: unknown[] = [];

  const during = (tx: Transaction): Transaction => {
    const { entities: items, properties: columns } = tx.query;
    const query = {
      ...tx.query,
      properties: new Proxy(columns, {
        get: (target, property) => {
          const value: unknown = Reflect.get(target, property);
          return property === "findMany"
            ? async (config: Parameters<typeof columns.findMany>[0]) => {
                const rows = await columns.findMany(config);
                columnsRead.resolve(undefined);
                return rows;
              }
            : value;
        },
      }),
      entities: new Proxy(items, {
        get: (target, property) => {
          const value: unknown = Reflect.get(target, property);
          return property === "findMany"
            ? async (config: Parameters<typeof items.findMany>[0]) => {
                await columnsRead.promise;
                if (changes.length === 0) {
                  changes.push(await change());
                }
                return await items.findMany(config);
              }
            : value;
        },
      }),
    };
    return new Proxy(tx, {
      get: (target, property) => {
        if (property === "query") {
          return query;
        }
        const value: unknown = Reflect.get(target, property);
        const bound: unknown =
          typeof value === "function" ? value.bind(target) : value;
        return bound;
      },
    });
  };

  return { changes, during };
};
