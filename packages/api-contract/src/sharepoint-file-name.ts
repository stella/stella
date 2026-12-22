/**
 * The file names SharePoint and OneDrive refuse, as Microsoft documents them
 * ("Restrictions and limitations in OneDrive and SharePoint"). The web form
 * and the API check one name the same way, before any upload.
 */

/** The longest file name accepted, in UTF-16 code units. */
export const SHAREPOINT_FILE_NAME_MAX_LENGTH = 255;

/** Characters SharePoint does not allow anywhere in a file name. */
export const SHAREPOINT_FILE_NAME_FORBIDDEN_CHARACTERS = [
  '"',
  "*",
  ":",
  "<",
  ">",
  "?",
  "/",
  "\\",
  "|",
] as const;

/** Why SharePoint would refuse a file name; the first problem found. */
export const SHAREPOINT_FILE_NAME_PROBLEM = {
  empty: "empty",
  tooLong: "too_long",
  /** A forbidden character or a control character. */
  forbiddenCharacter: "forbidden_character",
  /** A space at the start or the end. */
  edgeSpace: "edge_space",
  trailingDot: "trailing_dot",
  /** A name Windows or SharePoint keeps for itself, such as `CON` or `desktop.ini`. */
  reservedName: "reserved_name",
} as const;

export type SharepointFileNameProblem =
  (typeof SHAREPOINT_FILE_NAME_PROBLEM)[keyof typeof SHAREPOINT_FILE_NAME_PROBLEM];

export type SharepointFileNameCheck =
  | { type: "valid"; name: string }
  | { type: "invalid"; problem: SharepointFileNameProblem };

const FORBIDDEN = new Set<string>(SHAREPOINT_FILE_NAME_FORBIDDEN_CHARACTERS);

const isForbiddenCharacter = (character: string): boolean => {
  const code = character.codePointAt(0) ?? 0;
  return FORBIDDEN.has(character) || code < 0x20 || code === 0x7f;
};

// Device names count with any extension: Windows reads `CON.docx` as `CON`.
const RESERVED_STEM = /^(?:con|prn|aux|nul|com\d|lpt\d)$/u;
const RESERVED_NAMES = new Set([".lock", "desktop.ini"]);

const isReservedName = (name: string): boolean => {
  const lower = name.toLowerCase();
  return (
    RESERVED_NAMES.has(lower) ||
    RESERVED_STEM.test(lower.split(".").at(0) ?? "") ||
    lower.startsWith("~$") ||
    lower.includes("_vti_")
  );
};

const problemOf = (name: string): SharepointFileNameProblem | null => {
  if (name.length === 0) {
    return SHAREPOINT_FILE_NAME_PROBLEM.empty;
  }
  if (name.length > SHAREPOINT_FILE_NAME_MAX_LENGTH) {
    return SHAREPOINT_FILE_NAME_PROBLEM.tooLong;
  }
  if (Array.from(name).some(isForbiddenCharacter)) {
    return SHAREPOINT_FILE_NAME_PROBLEM.forbiddenCharacter;
  }
  if (name.startsWith(" ") || name.endsWith(" ")) {
    return SHAREPOINT_FILE_NAME_PROBLEM.edgeSpace;
  }
  if (name.endsWith(".")) {
    return SHAREPOINT_FILE_NAME_PROBLEM.trailingDot;
  }
  return isReservedName(name)
    ? SHAREPOINT_FILE_NAME_PROBLEM.reservedName
    : null;
};

/** Whether SharePoint accepts `name` as a file name, and if not, why. */
export const checkSharepointFileName = (
  name: string,
): SharepointFileNameCheck => {
  const problem = problemOf(name);
  return problem === null
    ? { type: "valid", name }
    : { type: "invalid", problem };
};

/** The last suffix belongs to the file. A leading dot belongs to its name. */
export const splitSharepointFileName = (fileName: string) => {
  const dot = fileName.lastIndexOf(".");
  return dot <= 0
    ? { stem: fileName, extension: "" }
    : { stem: fileName.slice(0, dot), extension: fileName.slice(dot) };
};
