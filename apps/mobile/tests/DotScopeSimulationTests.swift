import CoreGraphics
import Foundation

/// Runs in mobile-fingerprint-check.yml. By hand, from the repository root:
/// swiftc -parse-as-library -o /tmp/dots \
///   apps/mobile/modules/keyboard-dictation/ios/DotScopeSimulation.swift \
///   apps/mobile/tests/DotScopeSimulationTests.swift
/// /tmp/dots packages/ui/src/lib/speech-columns.fixtures.json
@main
struct DotScopeSimulationTests {
  static func main() {
    var speech = DotScopeSimulation()
    for frame in 0 ..< 60 {
      speech.receive(frame < 30 ? 0.9 : 0, elapsed: 0.04)
    }
    precondition(speech.bars(50, still: false)[1] > 0.8)
    precondition(speech.bars(50, still: false)[49] == 0)
    precondition(speech.bars(50, still: true)[0] == 0)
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
    precondition(speech.bars(50, still: false)[42] == 0)
    speech.receive(.nan, elapsed: 6)
    var quiet = 0
    speech.cells(in: size, rtl: false, still: false) { rect, alpha in
      precondition(rect.midY == 17 && alpha == 0.32)
      quiet += 1
    }
    precondition(quiet == 50)
    speech.receive(1, elapsed: 0.04)
    precondition(speech.bars(50, still: true)[49] == 1)
    sharedCases()
    shortPausesKeepBrightnessAndShape(size: size)
  }

  struct Case: Decodable {
    let name: String
    let samples: [DotScopeSimulation.Sample]
    let time: Double
    let columns: Int
    let shown: Double
    let frame: Double
    let bars: [Double]
  }

  /// The same samples must give the same bars as in @stll/ui.
  static func sharedCases() {
    guard let path = CommandLine.arguments.dropFirst().first,
          let data = FileManager.default.contents(atPath: path),
          let cases = try? JSONDecoder().decode([Case].self, from: data), !cases.isEmpty
    else { fatalError("Pass the path of speech-columns.fixtures.json") }
    for item in cases {
      let bars = DotScopeSimulation.columns(
        item.samples, time: item.time, count: item.columns, shown: item.shown, frame: item.frame
      )
      precondition(bars.count == item.bars.count, item.name)
      precondition(zip(bars, item.bars).allSatisfy { abs($0 - $1) < 0.000001 }, item.name)
    }
    print("Speech dots: \(cases.count) shared cases pass.")
  }

  static func shortPausesKeepBrightnessAndShape(size: CGSize) {
    for (columns, steps) in [14, 50, 70, 120, 160].flatMap({ count in
      [[40.0], [41.0], [33.0, 50.0, 37.0, 46.0]].map { (count, $0) }
    }) {
      let stretch = 2400 / Double(columns)
      // All but the newest column are finished.
      let finished = columns - 1
      var speech = DotScopeSimulation()
      var before: [Double] = []
      var place = 0.0
      var now = 0.0
      for frame in 1 ... 400 {
        // The same sum as in the simulation, so that both round alike.
        let elapsed = steps[frame % steps.count] / 1000
        speech.receive(frame % 9 < 6 ? 0.9 : 0, elapsed: elapsed)
        now += elapsed * 1000
        let bars = speech.bars(columns, still: false)
        let moved = Int((now / stretch).rounded(.down) - place)
        place += Double(moved)
        if frame > 1, moved < finished {
          precondition(Array(bars[..<(finished - moved)]) == Array(before[moved ..< finished]))
        }
        before = bars
        guard frame > 20 else { continue }
        var brightest: CGFloat = 0
        speech.cells(in: size, rtl: false, still: false) { _, alpha in
          brightest = max(brightest, alpha)
        }
        precondition(brightest > 0.9)
      }
    }
  }
}
