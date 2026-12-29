/** The review card on the security page. */
export const SIGN_IN_REVIEW_ID = "sign-in-review";

/**
 * Brings the review card to the reader. It opens above the list whose button
 * asks for it, so without this it appears outside the window. Focus follows,
 * so a screen reader and the keyboard continue from the card too.
 */
export const revealSignInReview = (card: HTMLElement | null) => {
  if (card === null) {
    return;
  }
  card.scrollIntoView({ block: "start" });
  card.focus({ preventScroll: true });
};
