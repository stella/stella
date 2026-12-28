//! What a refusal from stella means for an edit on this computer. Saving,
//! finishing and the status probe all read it here, so an ended edit is never
//! retried by one of them and closed by another.

use crate::types::ErrorResponse;

const TAKEN_OVER_CODE: &str = "desktop_edit_session_taken_over";
const ENDED_CODE: &str = "desktop_edit_session_ended";
const PERMISSION_REVOKED_CODE: &str = "desktop_edit_session_permission_revoked";
const DOCUMENT_REMOVED_CODE: &str = "desktop_edit_session_document_removed";
/// All a server older than desktop bridge version 72 says of an edit that has
/// ended, always in these words. Can go once no supported self-hosted server is
/// that old.
const UNCODED_ENDED_MESSAGE: &str = "Desktop edit session not found.";

/// Why stella no longer accepts an edit. No retry can change any of these.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum RemoteEnd {
  Closed,
  /// The document was moved or deleted together with its edits.
  DocumentRemoved,
  PermissionRevoked,
}

impl RemoteEnd {
  /// Whether the person can still open the document in stella.
  pub fn leaves_the_document(self) -> bool {
    match self {
      Self::Closed => true,
      Self::DocumentRemoved | Self::PermissionRevoked => false,
    }
  }

  pub fn title(self) -> &'static str {
    crate::i18n::t(match self {
      Self::Closed => "notification.editingEndedTitle",
      Self::DocumentRemoved => "notification.documentRemovedTitle",
      Self::PermissionRevoked => "notification.permissionRevokedTitle",
    })
  }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum RemoteRefusal {
  TakenOver,
  Ended(RemoteEnd),
  /// A conflict that may pass, a proxy's own answer, or an older server's word
  /// that the edit has ended: asking for the edit's status tells them apart.
  Unexplained,
  /// Says nothing about the edit itself, such as an expired token, which
  /// opening the document again from stella renews.
  Other,
}

pub fn read_refusal(status: u16, body: Option<&ErrorResponse>) -> RemoteRefusal {
  let code = body.and_then(|body| body.code.as_deref());
  match (status, code) {
    (409, Some(TAKEN_OVER_CODE)) => RemoteRefusal::TakenOver,
    // Only stella's own word ends an edit: a conflict may pass, and a proxy
    // answers 404 as well.
    (404 | 409, Some(ENDED_CODE)) => RemoteRefusal::Ended(RemoteEnd::Closed),
    (403, Some(PERMISSION_REVOKED_CODE)) => {
      RemoteRefusal::Ended(RemoteEnd::PermissionRevoked)
    }
    (404, Some(DOCUMENT_REMOVED_CODE)) => {
      RemoteRefusal::Ended(RemoteEnd::DocumentRemoved)
    }
    (404 | 409, None) => RemoteRefusal::Unexplained,
    _ => RemoteRefusal::Other,
  }
}

/// Reads the answer to the status question, the only one whose uncoded refusal
/// can end an edit.
pub fn read_status_refusal(status: u16, body: Option<&ErrorResponse>) -> RemoteRefusal {
  let refusal = read_refusal(status, body);
  let message = body.and_then(|body| body.message.as_deref());
  if refusal == RemoteRefusal::Unexplained
    && status == 404
    && message == Some(UNCODED_ENDED_MESSAGE)
  {
    return RemoteRefusal::Ended(RemoteEnd::Closed);
  }
  refusal
}

#[cfg(test)]
mod tests {
  use super::*;

  fn body(code: Option<&str>) -> ErrorResponse {
    ErrorResponse {
      code: code.map(str::to_string),
      message: Some("refused".into()),
    }
  }

  #[test]
  fn only_an_answer_about_the_edit_ends_it() {
    let ended = |end| RemoteRefusal::Ended(end);
    for (status, code, expected) in [
      (409, Some(TAKEN_OVER_CODE), RemoteRefusal::TakenOver),
      (409, Some(ENDED_CODE), ended(RemoteEnd::Closed)),
      (404, Some(ENDED_CODE), ended(RemoteEnd::Closed)),
      (409, None, RemoteRefusal::Unexplained),
      (404, None, RemoteRefusal::Unexplained),
      (404, Some("NOT_FOUND"), RemoteRefusal::Other),
      (
        404,
        Some(DOCUMENT_REMOVED_CODE),
        ended(RemoteEnd::DocumentRemoved),
      ),
      (
        403,
        Some(PERMISSION_REVOKED_CODE),
        ended(RemoteEnd::PermissionRevoked),
      ),
      (403, None, RemoteRefusal::Other),
      (401, None, RemoteRefusal::Other),
      (
        401,
        Some("desktop_edit_session_token_expired"),
        RemoteRefusal::Other,
      ),
      (500, None, RemoteRefusal::Other),
    ] {
      assert_eq!(
        read_refusal(status, Some(&body(code))),
        expected,
        "{status} {code:?}"
      );
    }
    assert_eq!(read_refusal(404, None), RemoteRefusal::Unexplained);
  }

  #[test]
  fn only_the_status_question_takes_an_older_servers_word() {
    let older = ErrorResponse {
      code: None,
      message: Some(UNCODED_ENDED_MESSAGE.into()),
    };
    assert_eq!(read_refusal(404, Some(&older)), RemoteRefusal::Unexplained);
    assert_eq!(
      read_status_refusal(404, Some(&older)),
      RemoteRefusal::Ended(RemoteEnd::Closed)
    );
    assert_eq!(
      read_status_refusal(409, Some(&older)),
      RemoteRefusal::Unexplained
    );
  }
}
