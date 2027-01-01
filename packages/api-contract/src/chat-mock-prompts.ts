// Only the development adapter and the browser journeys that drive it use these prompts.
export const MOCK_CHAT_PROMPT = {
  cancel: "Stream until stopped please",
  continuous: "Stream continuously please",
  consultPartialFailure: "Combine models with one worker failing please",
  editDocument: "Replace test document with revised agreement in this DOCX",
  editDocumentAgain:
    "Replace revised agreement with final contract in this DOCX",
  reviewDocument:
    "Propose replacing test document with revised agreement in this DOCX",
  editTemplate:
    "Suggest replacing test document with revised agreement in this template",
  createDocument: "Draft it as a document please",
  streamToolArguments: "streaming the arguments",
  emptyCompletion: "Return an empty completion please",
  emptyContinuation: "Ask me, then answer with nothing please",
  twoQuestions: "Ask me two questions about this matter one at a time please",
  citeDocumentPassage:
    "Quote the governing passage from the attached document please",
  verifySkillVersion:
    "Apply the active indemnity review checklist instructions please",
  checkAnonymizedRequest:
    "Confirm the request carries no protected name please",
  modelUnavailable: "Simulate unavailable model error please",
  moveSkillFile:
    "Move this file to the rules folder and say when it is reviewed please",
  askApproval: "Look the company up, asking me first please",
  askApprovalAfterAnswer:
    "Explain at length, then look the company up, asking me first please",
  checkMemory: "Check whether my saved preference is active please",
} as const;

export const MOCK_AI_STREAM_KIND_MARKERS = {
  reasoning: "Stream reasoning in tiny deltas please",
  status: "Stream status updates in tiny deltas please",
  subagent: "Stream a subagent run in tiny deltas please",
  text: "Stream the answer text in tiny deltas please",
  "tool-input": "Stream a tool input in tiny deltas please",
  "tool-output": "Stream tool outputs in tiny deltas please",
} as const;

export type MockAiStreamKind = keyof typeof MOCK_AI_STREAM_KIND_MARKERS;

export const MOCK_CHAT_REPLY =
  "Based on the documents in this workspace, the notice periods, governing " +
  "law, and liability caps are the provisions that differ most. Ask a " +
  "follow-up to open any of them at the cited passage.";
