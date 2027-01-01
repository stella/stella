/**
 * What a prompt says about the text extracted from a DOCX. Every reader of
 * that text (`extractDocxText`, a reviewer's blocks, the open document's
 * blocks) gets the wording with all tracked changes accepted, so the prompts
 * that hand it to a model share this one description of it.
 */
const DOCX_TEXT_CONTENTS =
  "Text extracted from a DOCX file is its wording with every open tracked " +
  "change accepted. Deleted words and comments are not in it, and nothing in " +
  "it marks that the file has open changes or comments.";

const SAY_TEXT_CANNOT_SHOW =
  "say that this text cannot show them; never state that there are none.";

/** For a prompt whose model has only the text. */
export const DOCX_TEXT_INSTRUCTION = `${DOCX_TEXT_CONTENTS} When asked about tracked changes, comments or earlier wording, ${SAY_TEXT_CANNOT_SHOW}`;

/** For a turn that has the open document's `read_changes` and `read_comments`. */
export const DOCX_TEXT_INSTRUCTION_WITH_REVIEW_TOOLS = `${DOCX_TEXT_CONTENTS} When asked about tracked changes, comments or earlier wording in the document open in the editor, call \`read_changes\` and \`read_comments\`. For any other DOCX, ${SAY_TEXT_CANNOT_SHOW}`;
