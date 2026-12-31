import UIKit

/// Dictated text: inserted where it was asked for, offered elsewhere, undone once.
extension KeyboardViewController {
  func take(_ result: KeyboardResult, store: KeyboardDictationStore) {
    switch result.outcome {
    case .text, .partial:
      if result.outcome == .partial {
        showNotice(.failed)
      }
      guard insertionTarget?.jobId == result.jobId,
            insertionTarget?.document == textDocumentProxy.documentIdentifier,
            let text = result.text, !text.isEmpty
      else { return }
      insert(text, jobId: result.jobId, store: store)
    case .cancelled: break
    case .silent:
      showNotice(.silent)
    case .failed:
      showNotice(.failed)
    }
    markTaken(result.jobId, store: store)
  }

  private func markTaken(_ jobId: String, store: KeyboardDictationStore) {
    store.write(
      Array((store.inserted + [jobId]).suffix(KeyboardDictationBridge.keptInserted)),
      KeyboardDictationBridge.insertedKey
    )
  }

  func canUndoLastDictation() -> Bool {
    guard let undo = lastUndo else {
      return false
    }
    let proxy = textDocumentProxy
    return undo.plan(
      before: proxy.documentContextBeforeInput ?? "",
      after: proxy.documentContextAfterInput ?? "",
      selected: proxy.selectedText
    ) != nil
  }

  @objc func secondaryActionTapped() {
    haptics.keyTap()
    switch actionKind {
    case .undo:
      performUndo()
    case .paste:
      pasteOffered()
    case .none, .cancel:
      break
    }
    render()
  }

  private func pasteOffered() {
    guard let store,
          let result = store.offeredResults(at: KeyboardDictationBridge.now()).first,
          let text = result.text
    else { return }
    insert(text, jobId: result.jobId, store: store)
    if result.outcome == .partial {
      showNotice(.failed)
    }
    markTaken(result.jobId, store: store)
  }

  private func performUndo() {
    guard let undo = lastUndo else {
      return
    }
    let proxy = textDocumentProxy
    guard
      let plan = undo.plan(
        before: proxy.documentContextBeforeInput ?? "",
        after: proxy.documentContextAfterInput ?? "",
        selected: proxy.selectedText
      )
    else {
      lastUndo = nil
      return
    }
    if plan.toEnd != 0 {
      proxy.adjustTextPosition(byCharacterOffset: plan.toEnd)
    }
    for _ in 0 ..< plan.deleteCount {
      proxy.deleteBackward()
    }
    if plan.back != 0 {
      proxy.adjustTextPosition(byCharacterOffset: plan.back)
    }
    lastUndo = nil
    keys.followCursor()
  }

  private func insert(_ text: String, jobId: String, store: KeyboardDictationStore) {
    let proxy = textDocumentProxy
    let beforeContext = proxy.documentContextBeforeInput ?? ""
    let afterContext = proxy.documentContextAfterInput ?? ""
    let before = beforeContext.last
    let opensWord = text.first.map { !".,;:!?)]}…".contains($0) } ?? false
    let runsOn = before.map { !$0.isWhitespace && !"([{„“‚'\"".contains($0) } ?? false
    let inserted = keys.field.takesWords && runsOn && opensWord ? " \(text)" : text
    proxy.insertText(inserted)
    store.write(
      KeyboardInsertion(jobId: jobId, insertedAt: KeyboardDictationBridge.now()),
      KeyboardDictationBridge.insertionKey
    )
    KeyboardDictationBridge.post(KeyboardDictationBridge.commandNotification(group: store.group))
    lastUndo = KeyboardDictationUndo(text: inserted, before: beforeContext, after: afterContext)
    keys.followCursor()
  }
}
