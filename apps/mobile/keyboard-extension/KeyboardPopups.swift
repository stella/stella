import UIKit

final class KeyPreviewPopup: UIView {
  weak var anchorKey: UIView?

  init(anchorKey: UIView, text: String) {
    self.anchorKey = anchorKey
    super.init(frame: .zero)
    isUserInteractionEnabled = false
    backgroundColor = KeyboardPalette.pressedKey
    layer.cornerRadius = 10
    layer.cornerCurve = .continuous

    let label = UILabel()
    label.text = text
    label.font = .systemFont(ofSize: 30, weight: .regular)
    label.textColor = .label
    label.textAlignment = .center
    label.autoresizingMask = [.flexibleWidth, .flexibleHeight]
    addSubview(label)
  }

  @available(*, unavailable)
  required init?(coder _: NSCoder) {
    nil
  }
}

final class AccentCallout: UIView {
  private let options: [String]
  private var cells: [UILabel] = []
  private var selectedIndex = 0

  var selected: String {
    options[selectedIndex]
  }

  init(options: [String]) {
    self.options = options
    super.init(frame: .zero)
    // The top row overlaps the toolbar. Keep its controls out of the accent choices.
    backgroundColor = KeyboardPalette.characterKey
    layer.cornerRadius = 12
    layer.cornerCurve = .continuous

    let stack = UIStackView()
    stack.semanticContentAttribute = .forceLeftToRight
    stack.distribution = .fillEqually
    stack.spacing = 2
    stack.translatesAutoresizingMaskIntoConstraints = false
    addSubview(stack)
    NSLayoutConstraint.activate([
      stack.leadingAnchor.constraint(equalTo: leadingAnchor, constant: 6),
      stack.trailingAnchor.constraint(equalTo: trailingAnchor, constant: -6),
      stack.topAnchor.constraint(equalTo: topAnchor, constant: 5),
      stack.bottomAnchor.constraint(equalTo: bottomAnchor, constant: -5),
    ])

    for option in options {
      let label = UILabel()
      label.text = option
      label.font = .systemFont(ofSize: 22, weight: .regular)
      label.textAlignment = .center
      label.layer.cornerRadius = 8
      label.layer.cornerCurve = .continuous
      label.clipsToBounds = true
      cells.append(label)
      stack.addArrangedSubview(label)
    }
    select(index: 0)
  }

  @available(*, unavailable)
  required init?(coder _: NSCoder) {
    nil
  }

  func select(at point: CGPoint) {
    guard !options.isEmpty, bounds.width > 0 else { return }
    let ratio = max(0, min(0.999, point.x / bounds.width))
    select(index: Int(ratio * CGFloat(options.count)))
  }

  func select(index: Int) {
    selectedIndex = max(0, min(options.count - 1, index))
    for (idx, cell) in cells.enumerated() {
      let active = idx == selectedIndex
      cell.backgroundColor = active ? .tintColor : .clear
      cell.textColor = active ? .white : .label
    }
  }
}
