/**
 * Lightweight registry so the hardware-keyboard Esc shortcut can stop the
 * currently visible running chat turn before falling back to navigating back.
 */
let activeStop: (() => void) | null = null;

/** Registers the visible chat composer's stop handler while its turn can stop. */
export const registerActiveTurnStop = (stop: () => void): (() => void) => {
  activeStop = stop;
  return () => {
    if (activeStop === stop) {
      activeStop = null;
    }
  };
};

/** Stops the active running turn if one is registered; returns whether one was stopped. */
export const stopActiveTurn = (): boolean => {
  if (activeStop === null) {
    return false;
  }
  activeStop();
  return true;
};
