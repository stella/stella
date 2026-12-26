import Foundation

/// A Lock Screen button as named by timerActivityActionTarget.
struct TimerActionTarget {
  enum Action: String, CaseIterable {
    case pause, resume
  }

  let action: Action
  let timerId: String

  init?(_ target: String) {
    let parts = target.split(separator: ":", maxSplits: 2, omittingEmptySubsequences: false)
    guard
      parts.count == 3,
      parts[0] == "stella-timer",
      let action = Action(rawValue: String(parts[1])),
      UUID(uuidString: String(parts[2])) != nil
    else {
      return nil
    }
    self.action = action
    self.timerId = String(parts[2])
  }
}
