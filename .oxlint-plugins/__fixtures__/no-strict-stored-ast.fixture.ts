// expect-error-fixture
export const fixture = String.raw`
// expect-error: no-strict-stored-ast/no-strict-stored-ast
import { hasUsableAst as usable } from "@stll/legal-ast";
import * as ast from "@stll/legal-ast/document-ast";
// expect-error: no-strict-stored-ast/no-strict-stored-ast
ast.isDocumentAst(row.payload);
// expect-error: no-strict-stored-ast/no-strict-stored-ast
const { documentAstSchema } = ast;
// expect-clean: no-strict-stored-ast/no-strict-stored-ast
ast.hasReadableAst(row.payload);
`;
