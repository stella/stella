import UIKit

/// Places a full-window branded privacy shield (system blur + Stella's
/// homepage hero gradient + centered Stella wordmark) over the app when it
/// resigns active so privileged matters and client data are not captured in
/// iOS App Switcher snapshots.
@MainActor
final class DevicePrivacyShield {
  static let shared = DevicePrivacyShield()

  private static let blurEnabledKey = "app.stll.devicePrivacy.blurEnabled"
  private static let overlayTag = 0x57E11A

  /// Until the interface mounts, use the device language, as the phone does at startup.
  var language = Locale.current.language.languageCode?.identifier ?? "en"

  fileprivate static let resourceBundle: Bundle = {
    let podBundle = Bundle(for: DevicePrivacyShield.self)
    let url = podBundle.url(forResource: "DevicePrivacyResources", withExtension: "bundle")
    return url.flatMap { Bundle(url: $0) } ?? podBundle
  }()

  private init() {}

  var isBlurEnabled: Bool {
    UserDefaults.standard.bool(forKey: Self.blurEnabledKey)
  }

  func setBlurEnabled(_ enabled: Bool) {
    UserDefaults.standard.set(enabled, forKey: Self.blurEnabledKey)
    if !enabled {
      hide()
    }
  }

  func show() {
    guard isBlurEnabled else {
      return
    }
    for window in activeWindows() {
      if window.viewWithTag(Self.overlayTag) != nil {
        continue
      }
      let container = UIVisualEffectView(effect: UIBlurEffect(style: .systemChromeMaterial))
      container.frame = window.bounds
      container.autoresizingMask = [.flexibleWidth, .flexibleHeight]
      container.tag = Self.overlayTag
      // The glass is see-through and a blur alone still shows the page's
      // shapes, so the shield brings its own cover.
      container.contentView.backgroundColor = .systemBackground.withAlphaComponent(0.85)

      let backdrop = HeroGradientImageView(frame: container.contentView.bounds)
      backdrop.autoresizingMask = [.flexibleWidth, .flexibleHeight]
      container.contentView.addSubview(backdrop)

      let image = UIImage(
        named: "wordmark-\(language)",
        in: Self.resourceBundle,
        compatibleWith: nil
      )
        ?? UIImage(named: "wordmark", in: Self.resourceBundle, compatibleWith: nil)
      let wordmark = UIImageView(image: image?.withRenderingMode(.alwaysTemplate))
      wordmark.tintColor = .label
      wordmark.contentMode = .scaleAspectFit
      wordmark.semanticContentAttribute = .forceLeftToRight
      wordmark.translatesAutoresizingMaskIntoConstraints = false
      container.contentView.addSubview(wordmark)

      NSLayoutConstraint.activate([
        wordmark.centerXAnchor.constraint(equalTo: container.contentView.centerXAnchor),
        wordmark.centerYAnchor.constraint(equalTo: container.contentView.centerYAnchor),
        wordmark.heightAnchor.constraint(equalToConstant: 36),
      ])
      if let size = image?.size, size.height > 0 {
        wordmark.widthAnchor.constraint(
          equalTo: wordmark.heightAnchor,
          multiplier: size.width / size.height
        ).isActive = true
      } else {
        wordmark.widthAnchor.constraint(equalToConstant: 0).isActive = true
      }

      window.addSubview(container)
    }
  }

  func hide() {
    for window in activeWindows() {
      window.viewWithTag(Self.overlayTag)?.removeFromSuperview()
    }
  }

  private func activeWindows() -> [UIWindow] {
    UIApplication.shared.connectedScenes
      .compactMap { $0 as? UIWindowScene }
      .flatMap(\.windows)
  }
}

/// Displays the brand's glass (`fluted-glass.png`, rendered from
/// `@stll/ui/fluted-glass-artwork`), quieter in dark mode.
private final class HeroGradientImageView: UIImageView {
  override init(frame: CGRect) {
    super.init(frame: frame)
    contentMode = .scaleAspectFill
    clipsToBounds = true
    isUserInteractionEnabled = false
    image = UIImage(
      named: "fluted-glass",
      in: DevicePrivacyShield.resourceBundle,
      compatibleWith: nil
    )
    applyAppearance()
    registerForTraitChanges([UITraitUserInterfaceStyle.self]) { (self: Self, _) in
      self.applyAppearance()
    }
  }

  required init?(coder _: NSCoder) {
    nil
  }

  private func applyAppearance() {
    alpha = traitCollection.userInterfaceStyle == .dark ? 0.5 : 0.72
  }
}
