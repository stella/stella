/**
 * The commands of the stella command-line client that product text prints. The
 * client is published on its own and cannot import this file; its tests prove
 * that every command and flag named here exists in its command tree.
 */

export const STELLA_CLI_INSTALL_COMMAND = "npm i -g @stll/cli";
export const STELLA_CLI_LOGIN_COMMAND = "stella auth login";
export const STELLA_CLI_LIBRARY_IMPORT_COMMAND = "stella library import";
