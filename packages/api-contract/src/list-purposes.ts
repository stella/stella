/**
 * What a list was made for, as its creator chose it: a `timeline` orders
 * events by date, `facts` collects what is known, `questions` what is still to
 * be found out, `requirements` what has to be met, and `open` is a list
 * deliberately tied to none of these.
 */
export const LIST_PURPOSES = [
  "timeline",
  "facts",
  "questions",
  "requirements",
  "open",
] as const;
export type ListPurpose = (typeof LIST_PURPOSES)[number];
