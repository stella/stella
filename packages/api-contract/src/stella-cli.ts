/**
 * The commands of the stella command-line client that product text prints. The
 * client is published on its own and cannot import this file; its tests prove
 * that every command and flag named here exists in its command tree.
 */

export const STELLA_CLI_INSTALL_COMMAND = "npm i -g @stll/cli";
export const STELLA_CLI_LOGIN_COMMAND = "stella auth login";
export const STELLA_CLI_LIBRARY_IMPORT_COMMAND = "stella library import";
/** Names the account and organization in effect, an API key included. */
export const STELLA_CLI_IDENTITY_COMMAND = "stella auth whoami";
export const STELLA_CLI_VERSION_COMMAND = "stella --version";
/** Updates a standalone client; one from npm or Homebrew is told its command. */
export const STELLA_CLI_UPDATE_COMMAND = "stella update";

/**
 * The first published client whose `library import` checks a Markdown book. The
 * client's tests compare it with the version the pending changesets produce.
 */
export const STELLA_CLI_LIBRARY_MARKDOWN_VERSION = "9.16.0";
