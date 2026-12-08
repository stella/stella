import { SHARED_SUBJECT_TITLES } from "./shared-subject-titles.generated";
import type { SubjectTitleJurisdiction } from "./subject-title-key";

// The key functions live apart from the generated list, so its generator does
// not import its own output.
export {
  SUBJECT_TITLE_JURISDICTIONS,
  subjectTitleKey,
  subjectTitleOpenings,
  titleAfterLead,
  type SubjectTitleJurisdiction,
} from "./subject-title-key";

let sharedSets:
  Readonly<Record<SubjectTitleJurisdiction, ReadonlySet<string>>> | undefined;

/**
 * Whether more than one statute bears this subject title, or a longer one it
 * opens (`o spotřebitelském úvěru`: 145/2010 Sb. and 257/2016 Sb.): printed
 * alone, it may mean any of them.
 */
export const isSharedSubjectTitle = (
  jurisdiction: SubjectTitleJurisdiction,
  key: string,
): boolean => {
  sharedSets ??= {
    CZE: new Set(SHARED_SUBJECT_TITLES.CZE),
    SVK: new Set(SHARED_SUBJECT_TITLES.SVK),
  };
  return sharedSets[jurisdiction].has(key);
};
