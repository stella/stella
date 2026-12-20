declare const values: number[];
declare const codes: number[];
declare const target: number[];
declare const format: (...parts: number[]) => string;

// oxlint-disable-next-line no-spread-into-call/no-spread-into-call -- Positive regression fixture for appending a list of any length.
target.push(...values);

// oxlint-disable-next-line no-spread-into-call/no-spread-into-call -- Positive regression fixture for the largest value of a list.
export const largest = Math.max(...values);

// oxlint-disable-next-line no-spread-into-call/no-spread-into-call -- Positive regression fixture for decoding a list of code units.
export const decoded = String.fromCodePoint.apply(null, codes);

// expect-clean: no-spread-into-call/no-spread-into-call
export const pair = Math.max(...[1, 2]);

// expect-clean: no-spread-into-call/no-spread-into-call
export const forward = (...parts: number[]) => format(...parts);

const STEPS = [1, 2, 3] as const;
const GROWING = [1, 2, 3];

// expect-clean: no-spread-into-call/no-spread-into-call
export const steps = format(...STEPS);

// oxlint-disable-next-line no-spread-into-call/no-spread-into-call -- Positive regression fixture for a plain array, which can grow.
export const growing = format(...GROWING);
