declare const translate: (key: string) => string;

// oxlint-disable-next-line no-persisted-name-placeholders/no-persisted-name-placeholders -- sampled legacy task create payload
export const task = { name: translate("tasks.untitled") };

// expect-clean: no-persisted-name-placeholders/no-persisted-name-placeholders
export const unnamedTask = { name: "" };
