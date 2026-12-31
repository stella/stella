import CoreGraphics
import Foundation

@main
struct DotScopeSimulationTests {
  static func main() {
    var speech = DotScopeSimulation()
    for frame in 0 ..< 60 {
      speech.receive(frame < 30 ? 0.9 : 0, elapsed: 0.04)
    }
    precondition(speech.sample(0, still: false) > 0.8)
    precondition(speech.sample(1, still: false) == 0)
    precondition(speech.sample(0, still: true) == 0)
    let size = CGSize(width: 250, height: 34)
    for rtl in [true, false] {
      var cells = 0
      speech.cells(in: size, rtl: rtl, still: false) { rect, alpha in
        precondition(rect.width == rect.height && CGRect(origin: .zero, size: size).contains(rect))
        precondition((0 ... 1).contains(alpha))
        if cells == 0 { precondition((rect.midX > size.width / 2) == rtl) }
        cells += 1
      }
      precondition(cells == 50 * 7)
    }
    speech.receive(1, elapsed: 0.9)
    precondition(speech.sample(0.85, still: false) == 0)
    speech.receive(.nan, elapsed: 6)
    var quiet = 0
    speech.cells(in: size, rtl: false, still: false) { rect, alpha in
      precondition(rect.midY == 17 && alpha == 0.32)
      quiet += 1
    }
    precondition(quiet == 50)
    speech.receive(1, elapsed: 0.04)
    precondition(speech.sample(1, still: true) == 1)
  }
}
