// expect-error-fixture
export const fixture = String.raw`
let busy = false;
declare const ref: { current: boolean };
declare function save(): Promise<void>;
export const unguarded = async () => {
  // expect-error: require-finally-flag-reset/require-finally-flag-reset
  busy = true;
  await save();
  busy = false;
  // expect-error: require-finally-flag-reset/require-finally-flag-reset
  ref.current = true;
  await save();
  ref.current = false;
};
export const guarded = async () => {
  // expect-clean: require-finally-flag-reset/require-finally-flag-reset
  busy = true;
  try {
    await save();
  } finally {
    busy = false;
  }
  return busy;
};
`;
