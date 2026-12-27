/** The number patterns a matter can take without writing one, by the name each
 *  has in `organization.matterNumber.presets`. */
export const MATTER_NUMBER_PRESETS = [
  { value: "{SEQ}", key: "sequential" },
  { value: "{YYYY}/{SEQ}", key: "yearSequential" },
  { value: "{YYYY}-{MM}/{SEQ}", key: "yearMonthSequential" },
] as const;

/** The ready pattern this is, or `undefined` for one the organization wrote. */
export const matterNumberPreset = (pattern: string) =>
  MATTER_NUMBER_PRESETS.find(({ value }) => value === pattern);
