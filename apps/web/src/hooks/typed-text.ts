/** Whether something the person typed is on the page and nowhere else yet. */
type HoldsTypedText = () => boolean;

let holders: readonly HoldsTypedText[] = [];

/** Has an editor tell of its text until the returned function is called. */
export const registerTypedText = (holds: HoldsTypedText): (() => void) => {
  holders = [...holders, holds];
  return () => {
    holders = holders.filter((other) => other !== holds);
  };
};

/** Whether any editor of the page holds text that is not stored. */
export const isTypedTextHeld = (): boolean => holders.some((holds) => holds());
