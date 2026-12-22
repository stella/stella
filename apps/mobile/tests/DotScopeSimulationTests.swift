import Foundation

@main
struct DotScopeSimulationTests {
  static func main() {
    var quiet = DotScopeSimulation()
    var speech = DotScopeSimulation()
    var peak: Float = 0
    var tail: Float = 0
    for frame in 0..<180 {
      quiet.receive(0, elapsed: 1.0 / 60)
      speech.receive(frame < 30 ? 0.9 : 0, elapsed: 1.0 / 60)
      for second in [false, true] {
        for col in -30...30 {
          let x = Float(col) / 30
          let y = speech.offset(x: x, width: 240, second: second)
          precondition(y.isFinite && abs(y) <= 1)
          if abs(col) == 30 { precondition(y == 0) }
          let delta = abs(y - quiet.offset(x: x, width: 240, second: second))
          // The carrier changes speed immediately. Until the delayed signal
          // arrives at the edges the opposing traces are still exact mirrors.
          if frame < 10 && abs(col) > 20 {
            precondition(y == -speech.offset(x: x, width: 240, second: !second))
          }
          if frame < 60 { peak = max(peak, delta) }
          if frame >= 170 { tail = max(tail, abs(y)) }
        }
      }
    }
    precondition(peak > 0.2 && tail < 0.1)
    speech.receive(.nan, elapsed: 20)
    precondition(speech.glow.isFinite)
  }
}
