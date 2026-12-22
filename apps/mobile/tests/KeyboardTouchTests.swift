import CoreGraphics

@main
struct KeyboardTouchTests {
  static func main() {
    for frame in [
      CGRect(x: 0, y: 0, width: 31, height: 41),
      CGRect(x: 100.5, y: 84.5, width: 36.5, height: 53),
    ] {
      for x in [-1, 1] {
        let edgeX = x < 0 ? frame.minX : frame.maxX
        for y in [-1, 1] {
          let edgeY = y < 0 ? frame.minY : frame.maxY
          let moves: [(CGFloat, CGFloat, Bool)] = [
            (0.0, 0.0, false), (12.49, 0, false), (0, 12.49, false),
            (12.5, 0, true), (0, 12.5, true), (7.5, 10, true), (7, 10, false),
          ]
          for (dx, dy, leaves) in moves {
            let point = CGPoint(x: edgeX + CGFloat(x) * dx, y: edgeY + CGFloat(y) * dy)
            precondition(KeyboardTouch.leavesKey(at: point, hitFrame: frame) == leaves)
          }
        }
      }
      for drop in [-500.0, 0, 55, 57.5, 57.51, 60] {
        let point = CGPoint(x: frame.midX, y: frame.midY + drop)
        precondition(KeyboardTouch.acceptsAccent(at: point, keyFrame: frame, cancelled: false) == (drop <= 57.5))
        precondition(!KeyboardTouch.acceptsAccent(at: point, keyFrame: frame, cancelled: true))
      }
    }
  }
}
