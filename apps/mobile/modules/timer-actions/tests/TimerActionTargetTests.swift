// From apps/mobile/modules/timer-actions:
// cat ios/TimerActionTarget.swift tests/TimerActionTargetTests.swift | swift - ../../../../packages/api-contract/src/timer-activity-targets.fixtures.json
import Foundation

struct Examples: Decodable {
  struct Button: Decodable {
    let target: String
    let action: String
    let timerId: String
  }

  let valid: [Button]
  let invalid: [String]
}

let file = URL(fileURLWithPath: CommandLine.arguments[1])
let examples = try JSONDecoder().decode(Examples.self, from: Data(contentsOf: file))
precondition(Set(examples.valid.map(\.action)) == Set(TimerActionTarget.Action.allCases.map(\.rawValue)))
for example in examples.valid {
  let parsed = TimerActionTarget(example.target)
  precondition(parsed?.action.rawValue == example.action, example.target)
  precondition(parsed?.timerId == example.timerId, example.target)
}
for target in examples.invalid {
  precondition(TimerActionTarget(target) == nil, target)
}
