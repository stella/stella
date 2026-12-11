// Fixture for no-object-shape-mutation.

const tag = Symbol("tag");

export const badAssign = (target: { id: string }) =>
  // oxlint-disable-next-line no-object-shape-mutation/no-object-shape-mutation -- fixture expects this violation
  Object.assign(target, { [tag]: true });

export const badSetPrototype = (target: object, proto: object) =>
  // oxlint-disable-next-line no-object-shape-mutation/no-object-shape-mutation -- fixture expects this violation
  Object.setPrototypeOf(target, proto);

export const badDelete = (target: { token?: string }) => {
  // oxlint-disable-next-line no-object-shape-mutation/no-object-shape-mutation -- fixture expects this violation
  delete target.token;
};

// expect-clean: no-object-shape-mutation/no-object-shape-mutation
export const goodSpread = (source: { id: string }) => ({
  ...source,
  extra: 1,
});

export const goodClearField = (target: { token?: string | undefined }) => {
  target.token = undefined;
};

export const goodHostMaps = (el: HTMLElement) => {
  Object.assign(el.dataset, { state: "open" });
  delete el.dataset["state"];
};
