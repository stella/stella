const cut = (intact: Uint8Array): Uint8Array =>
  intact.slice(0, Math.floor((intact.byteLength * 2) / 3));

const changedAt = (
  intact: Uint8Array,
  index: number,
  change: (byte: number) => number,
): Uint8Array =>
  intact.map((byte, position) => (position === index ? change(byte) : byte));

const middle = ({ byteLength }: Uint8Array): number =>
  Math.floor(byteLength / 2);

/**
 * The ways a stored payload stops being the one its key names. Each keeps
 * the key and the media type, so only the bytes can tell.
 */
export const DAMAGED_PAYLOADS = [
  { form: "cut short", damage: cut },
  {
    form: "holding another document",
    damage: () => new TextEncoder().encode("Another decision's document."),
  },
  {
    form: "changed by one bit",
    // The lowest bit, so ASCII text stays text of the same length.
    damage: (intact: Uint8Array) =>
      changedAt(intact, middle(intact), (byte) =>
        byte % 2 === 0 ? byte + 1 : byte - 1,
      ),
  },
  { form: "empty", damage: () => new Uint8Array(0) },
  {
    form: "no longer valid text",
    damage: (intact: Uint8Array) =>
      changedAt(intact, middle(intact), () => 0xff),
  },
] as const;
