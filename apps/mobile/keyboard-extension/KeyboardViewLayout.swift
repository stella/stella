import UIKit

/// The strip above the keys and the keys under it, built once as the view loads.
extension KeyboardViewController {
  static func iconCapsuleConfig(symbol: String) -> UIButton.Configuration {
    var config = UIButton.Configuration.filled()
    config.cornerStyle = .capsule
    config.baseBackgroundColor = KeyboardPalette.accessoryCapsule
    config.baseForegroundColor = .label
    config.contentInsets = .zero
    config.image = UIImage(
      systemName: symbol,
      withConfiguration: UIImage.SymbolConfiguration(pointSize: 15, weight: .medium)
    )
    return config
  }

  func dismissPins() {
    pinMenuLease = nil
    pinsButton.contextMenuInteraction?.dismissMenu()
  }

  func layout() {
    view.backgroundColor = KeyboardPalette.backing

    // Quiet single-row 44 pt accessory strip.
    accessoryRow.translatesAutoresizingMaskIntoConstraints = false
    view.addSubview(accessoryRow)

    setUpPins()
    updateTimerButton()
    timerButton.addTarget(self, action: #selector(timerTapped), for: .touchUpInside)
    addCancelButton()
    addLeftControls()
    addDictationControls()
    addKeys()

    let height = view.heightAnchor.constraint(
      equalToConstant: KeyboardMetrics.contentHeight(compact: false)
    )
    height.priority = .defaultHigh
    heightConstraint = height

    NSLayoutConstraint.activate([height] + accessoryConstraints() + controlConstraints() + [
      keys.leadingAnchor.constraint(equalTo: view.leadingAnchor),
      keys.trailingAnchor.constraint(equalTo: view.trailingAnchor),
      keys.topAnchor.constraint(
        equalTo: accessoryRow.bottomAnchor, constant: KeyboardMetrics.accessoryGap
      ),
      keys.bottomAnchor.constraint(equalTo: view.safeAreaLayoutGuide.bottomAnchor, constant: -4),
    ])
  }

  private func setUpPins() {
    pinsButton.configuration = Self.iconCapsuleConfig(symbol: "pin")
    pinsButton.accessibilityLabel = strings.pins
    pinsButton.showsMenuAsPrimaryAction = true
    pinsButton.menu = UIMenu(children: [UIDeferredMenuElement.uncached { [weak self] complete in
      guard let self, self.hasFullAccess, let lease = self.store?.pins() else {
        complete([UIAction(title: KeyboardStrings.current.pinsExpired, attributes: .disabled) { _ in
        }])
        return
      }
      let document = self.textDocumentProxy.documentIdentifier
      let id = lease.id
      self.pinMenuLease = id
      complete(lease.groups.enumerated().map { section, group in
        UIMenu(title: group.name, children: group.pins.enumerated().map { index, text in
          UIAction(title: String(text.prefix(72))) { [weak self] _ in
            guard let self, self.hasFullAccess,
                  self.textDocumentProxy.documentIdentifier == document,
                  let current = self.store?.pins(), current.id == id,
                  current.groups.indices.contains(section),
                  current.groups[section].pins.indices.contains(index)
            else { return }
            self.textDocumentProxy.insertText(current.groups[section].pins[index])
            self.keys.followCursor()
          }
        })
      })
    }])
  }

  private func addCancelButton() {
    cancelButton.translatesAutoresizingMaskIntoConstraints = false
    cancelButton.configuration = Self.iconCapsuleConfig(symbol: "xmark")
    cancelButton.accessibilityLabel = strings.cancel
    cancelButton.addTarget(self, action: #selector(cancelTapped), for: .touchUpInside)
    cancelButton.isHidden = true
    accessoryRow.addSubview(cancelButton)
  }

  private func addLeftControls() {
    noticeLabel.font = .systemFont(ofSize: 12, weight: .medium)
    noticeLabel.textColor = .secondaryLabel
    noticeLabel.numberOfLines = 2
    noticeLabel.lineBreakMode = .byTruncatingTail
    noticeLabel.isHidden = true

    leftControls.axis = .horizontal
    leftControls.alignment = .center
    leftControls.spacing = 6
    leftControls.translatesAutoresizingMaskIntoConstraints = false
    for button in [timerButton, pinsButton] {
      button.configurationUpdateHandler = { control in
        control.configuration?.baseBackgroundColor = control.isHighlighted
          ? KeyboardPalette.pressedKey : KeyboardPalette.accessoryCapsule
      }
    }
    leftControls.addArrangedSubview(timerButton)
    leftControls.addArrangedSubview(pinsButton)
    dictateInApp.setTitle(strings.openToDictate, for: .normal)
    dictateInApp.titleLabel?.adjustsFontSizeToFitWidth = true
    dictateInApp.addTarget(self, action: #selector(startThroughApp), for: .touchUpInside)
    dictateInApp.isHidden = true
    leftControls.addArrangedSubview(dictateInApp)
    chooseTimerButton.setTitle(strings.timerChoose, for: .normal)
    chooseTimerButton.titleLabel?.adjustsFontSizeToFitWidth = true
    chooseTimerButton.isHidden = true
    chooseTimerButton.addAction(UIAction { [weak self] _ in
      self?.open(route: \.timersRoute, query: [])
    }, for: .touchUpInside)
    leftControls.addArrangedSubview(chooseTimerButton)
    leftControls.addArrangedSubview(noticeLabel)
    accessoryRow.addSubview(leftControls)
  }

  private func addDictationControls() {
    waveform.backgroundColor = KeyboardPalette.accessoryCapsule
    waveform.translatesAutoresizingMaskIntoConstraints = false
    waveform.isHidden = true
    accessoryRow.addSubview(waveform)

    spinner.translatesAutoresizingMaskIntoConstraints = false
    spinner.hidesWhenStopped = true
    spinner.isUserInteractionEnabled = false

    secondaryActionButton.translatesAutoresizingMaskIntoConstraints = false
    secondaryActionButton.addTarget(
      self, action: #selector(secondaryActionTapped), for: .touchUpInside
    )
    secondaryActionButton.isHidden = true
    accessoryRow.addSubview(secondaryActionButton)

    micButton.translatesAutoresizingMaskIntoConstraints = false
    micButton.addTarget(self, action: #selector(micDown), for: .touchDown)
    micButton.addTarget(self, action: #selector(micUpInside), for: .touchUpInside)
    micButton.addTarget(self, action: #selector(micCancel), for: [.touchUpOutside, .touchCancel])
    accessoryRow.addSubview(micButton)
    accessoryRow.addSubview(spinner)
  }

  private func addKeys() {
    keys.translatesAutoresizingMaskIntoConstraints = false
    keys.haptics = haptics
    keys.nextKeyboardButton.addTarget(
      self, action: #selector(handleInputModeList(from:with:)), for: .allTouchEvents
    )
    keys.presentEmoji = { [weak self] panel in
      guard let self else { return }
      panel.translatesAutoresizingMaskIntoConstraints = false
      self.view.addSubview(panel)
      NSLayoutConstraint.activate([
        panel.leadingAnchor.constraint(equalTo: self.keys.leadingAnchor),
        panel.trailingAnchor.constraint(equalTo: self.keys.trailingAnchor),
        panel.topAnchor.constraint(equalTo: self.view.topAnchor),
        panel.bottomAnchor.constraint(equalTo: self.keys.bottomAnchor),
      ])
    }
    keys.insert = { [weak self] text in
      self?.lastUndo = nil
      self?.textDocumentProxy.insertText(text)
    }
    keys.deleteBackward = { [weak self] in
      self?.lastUndo = nil
      self?.textDocumentProxy.deleteBackward()
    }
    keys.adjustCursor = { [weak self] offset in
      self?.textDocumentProxy.adjustTextPosition(byCharacterOffset: offset)
    }
    keys.hasSelection = { [weak self] in
      !(self?.textDocumentProxy.selectedText ?? "").isEmpty
    }
    keys.textBeforeCursor = { [weak self] in
      self?.textDocumentProxy.documentContextBeforeInput ?? ""
    }
    keys.wantsCapital = { [weak self] in
      self?.wantsCapital() ?? false
    }
    view.addSubview(keys)
  }

  /// The strip, and the microphone and its neighbour at its trailing end.
  private func accessoryConstraints() -> [NSLayoutConstraint] {
    [
      accessoryRow.leadingAnchor.constraint(
        equalTo: view.leadingAnchor, constant: KeyboardMetrics.horizontalInset
      ),
      accessoryRow.trailingAnchor.constraint(
        equalTo: view.trailingAnchor, constant: -KeyboardMetrics.horizontalInset
      ),
      accessoryRow.topAnchor.constraint(
        equalTo: view.topAnchor, constant: KeyboardMetrics.accessoryTop
      ),
      accessoryRow.heightAnchor.constraint(equalToConstant: KeyboardMetrics.accessoryHeight),

      micButton.trailingAnchor.constraint(equalTo: accessoryRow.trailingAnchor),
      micButton.centerYAnchor.constraint(equalTo: accessoryRow.centerYAnchor),
      micButton.widthAnchor.constraint(equalToConstant: 48),
      micButton.heightAnchor.constraint(equalToConstant: 34),

      secondaryActionButton.trailingAnchor.constraint(
        equalTo: micButton.leadingAnchor, constant: -6
      ),
      secondaryActionButton.centerYAnchor.constraint(equalTo: accessoryRow.centerYAnchor),
      secondaryActionButton.widthAnchor.constraint(equalToConstant: 44),
      secondaryActionButton.heightAnchor.constraint(equalToConstant: 34),
    ]
  }

  /// The controls at the strip's leading end, and what a dictation shows in their place.
  private func controlConstraints() -> [NSLayoutConstraint] {
    [
      leftControls.leadingAnchor.constraint(equalTo: accessoryRow.leadingAnchor),
      leftControls.centerYAnchor.constraint(equalTo: accessoryRow.centerYAnchor),
      leftControls.trailingAnchor.constraint(
        lessThanOrEqualTo: secondaryActionButton.leadingAnchor, constant: -8
      ),

      pinsButton.widthAnchor.constraint(equalToConstant: 44),
      pinsButton.heightAnchor.constraint(equalToConstant: 34),
      timerButton.heightAnchor.constraint(equalToConstant: 34),
      timerButton.widthAnchor.constraint(equalToConstant: 44),
      cancelButton.trailingAnchor.constraint(equalTo: micButton.leadingAnchor, constant: -6),
      cancelButton.centerYAnchor.constraint(equalTo: accessoryRow.centerYAnchor),
      cancelButton.widthAnchor.constraint(equalToConstant: 44),
      cancelButton.heightAnchor.constraint(equalToConstant: 34),

      waveform.leadingAnchor.constraint(equalTo: accessoryRow.leadingAnchor),
      waveform.trailingAnchor.constraint(equalTo: cancelButton.leadingAnchor, constant: -6),
      waveform.heightAnchor.constraint(equalToConstant: 34),
      waveform.centerYAnchor.constraint(equalTo: accessoryRow.centerYAnchor),
      spinner.centerXAnchor.constraint(equalTo: micButton.centerXAnchor),
      spinner.centerYAnchor.constraint(equalTo: accessoryRow.centerYAnchor),
    ]
  }
}
