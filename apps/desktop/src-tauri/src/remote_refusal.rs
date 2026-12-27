//! What a refusal from stella means for an edit on this computer. Saving,
//! finishing and the status probe all read it here, so an ended edit is never
//! retried by one of them and closed by another.

use crate::types::ErrorResponse;

const TAKEN_OVER_CODE: &str = "desktop_edit_session_taken_over";
const PERMISSION_REVOKED_CODE: &str = "desktop_edit_session_permission_revoked";
const DOCUMENT_REMOVED_CODE: &str = "desktop_edit_session_document_removed";

/// Why stella no longer accepts an edit. No retry can change any of these.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum RemoteEnd {
  Closed,
  /// The document was moved or deleted together with its edits.
  DocumentRemoved,
  PermissionRevoked,
}

impl RemoteEnd {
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
  /// Says nothing about the edit itself, such as an expired token, which
  /// opening the document again from stella renews.
  Other,
}

pub fn read_refusal(status: u16, body: Option<&ErrorResponse>) -> RemoteRefusal {
  let code = body.and_then(|body| body.code.as_deref());
  match (status, code) {
    (409, Some(TAKEN_OVER_CODE)) => RemoteRefusal::TakenOver,
    (409, _) => RemoteRefusal::Ended(RemoteEnd::Closed),
    (403, Some(PERMISSION_REVOKED_CODE)) => {
      RemoteRefusal::Ended(RemoteEnd::PermissionRevoked)
    }
    (404, Some(DOCUMENT_REMOVED_CODE)) => {
      RemoteRefusal::Ended(RemoteEnd::DocumentRemoved)
    }
    // A proxy's own 404 carries no message from stella.
    (404, _) if body.is_some_and(|body| body.message.is_some()) => {
      RemoteRefusal::Ended(RemoteEnd::Closed)
    }
    _ => RemoteRefusal::Other,
  }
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
      (409, None, ended(RemoteEnd::Closed)),
      (404, None, ended(RemoteEnd::Closed)),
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
    assert_eq!(read_refusal(404, None), RemoteRefusal::Other);
  }
}
