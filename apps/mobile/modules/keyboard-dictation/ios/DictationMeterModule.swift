import ExpoModulesCore
import UIKit

public class DictationMeterModule: Module {
  public func definition() -> ModuleDefinition {
    Name("DictationMeter")
    View(DictationMeterView.self) {
      Prop("level") { (view: DictationMeterView, level: Double) in
        view.meter.update(level: Float(level))
      }
    }
  }
}

final class DictationMeterView: ExpoView {
  let meter = KeyboardWaveformView()

  required init(appContext: AppContext? = nil) {
    super.init(appContext: appContext)
    meter.autoresizingMask = [.flexibleWidth, .flexibleHeight]
    meter.frame = bounds
    addSubview(meter)
  }
}
