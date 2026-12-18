import UIKit

/// The stella keyboard: dictation into any app with Stella's cloud models,
/// full typing keys or a compact dictation bar, live voice waveform, safe
/// dictation undo, and configurable haptics (including a true non-haptic mode).
///
/// A keyboard may not record, so the stella app records and transcribes through
/// the signed-in account's cloud models, and the two talk through the App Group
/// (`KeyboardDictationBridge.swift`, copied in at prebuild).
final class KeyboardViewController: UIInputViewController {
  private struct Configuration {
    let group: String
    let scheme: String
    let dictateRoute: String
    let setupRoute: String
  }

  /// What the big key does and what the status line says.
  private enum Mode: Equatable {
    case noFullAccess
    /// The app's microphone is off: the key opens the app.
    case cold
    case ready
    case starting
    case recording
    case transcribing
    case stalled
  }

  private enum Notice {
    case silent
    case failed
  }

  private enum ActionKind {
    case none
    case cancel
    case undo
    case paste
  }

  /// Held this long, the big key records until it is let go.
  private static let holdToTalk: TimeInterval = 0.35
  /// A start the app has not taken up within this long was refused.
  private static let startWindowMs: Int64 = 3_000
  private static let fullKeyboardHeight: CGFloat = 316
  private static let dictationBarHeight: CGFloat = 148

  private let strings = KeyboardStrings.current
  private let haptics = KeyboardHaptics()
  private var configuration: Configuration?
  private var store: KeyboardDictationStore?
  private var language = KeyboardDictationBridge.languages[0]
  private var cloudModels: [KeyboardCloudModel] = []
  private var selectedModelId: String?
  private var keyboardMode: KeyboardModeChoice = .full
  /// The dictation this keyboard started or came back to stop; its text
  /// goes in at the cursor when it arrives.
  private var pendingJob: String?
  private var pendingSince: Int64 = 0
  private var lastUndo: KeyboardDictationUndo?
  private var notice: Notice?
  private var mode: Mode = .cold
  private var actionKind: ActionKind = .none
  private var holdTimer: Timer?
  private var holding = false
  private var stopOnRelease = false
  private var refreshTimer: Timer?
  private var observing = false

  private let statusLabel = UILabel()
  private let actionButton = UIButton(type: .system)
  private let micButton = UIButton(type: .system)
  private let languageButton = UIButton(type: .system)
  private let modelButton = UIButton(type: .system)
  private let waveform = KeyboardWaveformView()
  private let compactBar = UIStackView()
  private let compactNextKeyboardButton = UIButton(type: .system)
  private var heightConstraint: NSLayoutConstraint?

  private lazy var keys = KeyboardKeys(
    layout: .fallback,
    labels: KeyboardKeys.Labels(
      shift: strings.shift, capsLock: strings.capsLock, symbols: strings.symbols,
      moreSymbols: strings.moreSymbols, letters: strings.letters, space: strings.space,
      delete: strings.delete, newLine: strings.newLine, nextKeyboard: strings.nextKeyboard))
  private let spinner = UIActivityIndicatorView(style: .medium)

  override func viewDidLoad() {
    super.viewDidLoad()
    configuration = Self.readConfiguration()
    layout()
  }

  override func viewWillAppear(_ animated: Bool) {
    super.viewWillAppear(animated)
    store = hasFullAccess ? configuration.flatMap { KeyboardDictationStore(group: $0.group) } : nil
    syncPreferencesFromStore()
    if let store {
      store.write(KeyboardDictationBridge.now(), KeyboardDictationBridge.keyboardSeenKey)
      // Back from the app with a dictation still recording: this keyboard
      // stops it, and inserts its text.
      let now = KeyboardDictationBridge.now()
      if let snapshot = store.snapshot, snapshot.phase == .recording, snapshot.isLive(at: now),
        let jobId = snapshot.jobId
      {
        pendingJob = jobId
        pendingSince = now
      }
      startObserving(group: store.group)
    }
    keys.followCursor()
    refreshTimer = Timer.scheduledTimer(withTimeInterval: 1, repeats: true) { [weak self] _ in
      self?.render()
    }
    render()
  }

  override func viewWillDisappear(_ animated: Bool) {
    super.viewWillDisappear(animated)
    refreshTimer?.invalidate()
    refreshTimer = nil
    keys.stop()
    holdTimer?.invalidate()
    if holding, let jobId = pendingJob {
      send(.stop, jobId: jobId)
    }
    holding = false
    stopOnRelease = false
    pendingJob = nil
    notice = nil
    stopObserving()
  }

  override func viewWillLayoutSubviews() {
    super.viewWillLayoutSubviews()
    keys.nextKeyboardButton.isHidden = !needsInputModeSwitchKey
    compactNextKeyboardButton.isHidden = !needsInputModeSwitchKey
  }

  // MARK: - State

  private func syncPreferencesFromStore() {
    haptics.configure(store?.haptics ?? .off, allowed: hasFullAccess)
    keys.haptics = haptics
    let nextMode = store?.mode ?? .full
    if nextMode != keyboardMode {
      keyboardMode = nextMode
      applyKeyboardMode()
    }
    if let store {
      if let chosen = store.read(String.self, KeyboardDictationBridge.languageKey),
        KeyboardDictationBridge.languages.contains(chosen)
      {
        language = chosen
      }
      cloudModels = store.cloudModels
      selectedModelId = store.selectedCloudModelId
    } else {
      cloudModels = []
      selectedModelId = nil
    }
    keys.use(
      store?.read(String.self, KeyboardDictationBridge.layoutKey)
        .flatMap(KeyboardLayoutChoice.init(rawValue:)) ?? .fallback)
  }

  private func applyKeyboardMode() {
    let compact = keyboardMode == .dictationBar
    keys.isHidden = compact
    compactBar.isHidden = !compact
    heightConstraint?.constant = compact ? Self.dictationBarHeight : Self.fullKeyboardHeight
  }

  private func render() {
    syncPreferencesFromStore()
    let now = KeyboardDictationBridge.now()
    guard let store else {
      mode = .noFullAccess
      apply(offered: false, audioLevel: nil)
      return
    }
    let snapshot = store.snapshot
    if let jobId = pendingJob, let result = store.results.first(where: { $0.jobId == jobId }) {
      take(result, store: store)
    }
    if let jobId = pendingJob {
      if let snapshot, snapshot.jobId == jobId, snapshot.isLive(at: now) {
        mode = snapshot.phase == .transcribing ? .transcribing : .recording
      } else if snapshot?.isLive(at: now) != true {
        mode =
          now - pendingSince >= KeyboardDictationBridge.stalledAfterMs ? .stalled : .starting
      } else if now - pendingSince < Self.startWindowMs {
        mode = .starting
      } else {
        pendingJob = nil
        notice = .failed
        mode = snapshot?.isWarm(at: now) == true ? .ready : .cold
      }
    } else {
      mode = snapshot?.isWarm(at: now) == true ? .ready : .cold
    }
    apply(
      offered: pendingJob == nil && !store.offeredResults(at: now).isEmpty,
      audioLevel: mode == .recording ? snapshot?.audioLevel : nil)
  }

  private func take(_ result: KeyboardResult, store: KeyboardDictationStore) {
    switch result.outcome {
    case .text:
      if let text = result.text, !text.isEmpty {
        insert(text)
      }
    case .silent:
      notice = .silent
    case .failed:
      notice = .failed
    }
    markTaken(result.jobId, store: store)
    pendingJob = nil
  }

  private func markTaken(_ jobId: String, store: KeyboardDictationStore) {
    store.write(
      Array((store.inserted + [jobId]).suffix(KeyboardDictationBridge.keptInserted)),
      KeyboardDictationBridge.insertedKey)
  }

  private func canUndoLastDictation() -> Bool {
    guard let undo = lastUndo else {
      return false
    }
    let proxy = textDocumentProxy
    return undo.plan(
      before: proxy.documentContextBeforeInput ?? "",
      after: proxy.documentContextAfterInput ?? "",
      selected: proxy.selectedText) != nil
  }

  private func apply(offered: Bool, audioLevel: Float?) {
    statusLabel.text = statusText()
    let recording = mode == .recording
    let busy = mode == .starting || mode == .transcribing
    var mic = micButton.configuration ?? .filled()
    mic.image = UIImage(
      systemName: recording ? "stop.fill" : "mic.fill",
      withConfiguration: UIImage.SymbolConfiguration(pointSize: 20, weight: .semibold))
    mic.title = recording ? strings.stop : strings.dictate
    mic.imagePadding = 8
    mic.baseBackgroundColor = recording ? .systemRed : .tintColor
    mic.baseForegroundColor = .white
    micButton.configuration = mic
    micButton.isEnabled = !busy
    micButton.accessibilityLabel = recording ? strings.stop : strings.dictate

    waveform.isHidden = !recording
    if recording {
      waveform.update(level: audioLevel)
    }

    if busy {
      spinner.startAnimating()
    } else {
      spinner.stopAnimating()
    }

    let cancellable = recording || mode == .transcribing || mode == .starting
    if cancellable {
      actionKind = .cancel
    } else if canUndoLastDictation() {
      actionKind = .undo
    } else if offered {
      actionKind = .paste
    } else {
      actionKind = .none
    }
    actionButton.isHidden = actionKind == .none
    var action = actionButton.configuration ?? .tinted()
    switch actionKind {
    case .none:
      break
    case .cancel:
      action.title = strings.cancel
      action.image = nil
    case .undo:
      action.title = strings.undo
      action.image = UIImage(systemName: "arrow.uturn.backward")
    case .paste:
      action.title = strings.paste
      action.image = UIImage(systemName: "doc.on.clipboard")
    }
    actionButton.configuration = action

    var languageKey = languageButton.configuration ?? .filled()
    languageKey.title = language == "auto" ? strings.languageAutoShort : language.uppercased()
    languageButton.configuration = languageKey
    languageButton.accessibilityValue = languageName(language)

    modelButton.isHidden = cloudModels.isEmpty
    if !cloudModels.isEmpty {
      var modelKey = modelButton.configuration ?? .filled()
      let label = activeCloudModelLabel()
      modelKey.title = label
      modelButton.configuration = modelKey
      modelButton.accessibilityValue = label
    }
  }

  private func activeCloudModelLabel() -> String {
    guard let selectedModelId,
      let match = cloudModels.first(where: { $0.id == selectedModelId })
    else {
      return strings.modelDefault
    }
    return Self.shortModelLabel(match.label)
  }

  private static func shortModelLabel(_ label: String) -> String {
    let trimmed = label.trimmingCharacters(in: .whitespacesAndNewlines)
    guard trimmed.count > 12 else {
      return trimmed
    }
    return String(trimmed.prefix(11)) + "…"
  }

  private func statusText() -> String {
    switch mode {
    case .noFullAccess:
      return strings.fullAccess
    case .starting:
      return strings.starting
    case .recording:
      return holding ? strings.holding : strings.recording
    case .transcribing:
      return strings.transcribing
    case .stalled:
      return strings.stalled
    case .cold, .ready:
      switch notice {
      case .silent:
        return strings.silent
      case .failed:
        return strings.failed
      case nil:
        return mode == .ready ? strings.ready : strings.openToDictate
      }
    }
  }

  // MARK: - The big key

  @objc private func micDown() {
    notice = nil
    stopOnRelease = mode == .recording
    guard mode == .ready else {
      return
    }
    holdTimer = Timer.scheduledTimer(withTimeInterval: Self.holdToTalk, repeats: false) {
      [weak self] _ in
      guard let self else {
        return
      }
      self.holdTimer = nil
      self.holding = true
      self.haptics.dictationStart()
      self.startDictation()
    }
  }

  @objc private func micUp() {
    let tapped = holdTimer != nil
    holdTimer?.invalidate()
    holdTimer = nil
    if holding || stopOnRelease {
      holding = false
      stopOnRelease = false
      if let jobId = pendingJob {
        haptics.dictationStop()
        send(.stop, jobId: jobId)
      }
      render()
      return
    }
    if tapped {
      haptics.dictationStart()
      startDictation()
      return
    }
    switch mode {
    case .noFullAccess:
      open(route: \.setupRoute, query: [])
    case .cold:
      let handoff = KeyboardHandoff(
        jobId: UUID().uuidString.lowercased(), language: language, modelId: selectedModelId,
        sentAt: KeyboardDictationBridge.now())
      store?.write(handoff, KeyboardDictationBridge.handoffKey)
      var query = [
        URLQueryItem(name: "job", value: handoff.jobId),
        URLQueryItem(name: "language", value: handoff.language),
        URLQueryItem(name: "at", value: String(handoff.sentAt)),
      ]
      if let modelId = handoff.modelId, !modelId.isEmpty {
        query.append(URLQueryItem(name: "model", value: modelId))
      }
      open(route: \.dictateRoute, query: query)
    case .stalled:
      open(route: \.dictateRoute, query: [])
    case .ready, .starting, .recording, .transcribing:
      break
    }
    render()
  }

  private func startDictation() {
    let jobId = UUID().uuidString.lowercased()
    pendingJob = jobId
    pendingSince = KeyboardDictationBridge.now()
    send(.start, jobId: jobId)
    render()
  }

  @objc private func actionTapped() {
    haptics.keyTap()
    switch actionKind {
    case .none:
      break
    case .cancel:
      if let jobId = pendingJob {
        send(.cancel, jobId: jobId)
        pendingJob = nil
      }
    case .undo:
      performUndo()
    case .paste:
      if let store,
        let result = store.offeredResults(at: KeyboardDictationBridge.now()).first,
        let text = result.text
      {
        insert(text)
        markTaken(result.jobId, store: store)
      }
    }
    render()
  }

  private func performUndo() {
    guard let undo = lastUndo else {
      return
    }
    let proxy = textDocumentProxy
    guard
      let plan = undo.plan(
        before: proxy.documentContextBeforeInput ?? "",
        after: proxy.documentContextAfterInput ?? "",
        selected: proxy.selectedText)
    else {
      lastUndo = nil
      return
    }
    if plan.toEnd != 0 {
      proxy.adjustTextPosition(byCharacterOffset: plan.toEnd)
    }
    for _ in 0..<plan.deleteCount {
      proxy.deleteBackward()
    }
    if plan.back != 0 {
      proxy.adjustTextPosition(byCharacterOffset: plan.back)
    }
    lastUndo = nil
    keys.followCursor()
  }

  private func send(_ kind: KeyboardCommandKind, jobId: String) {
    guard let store else {
      return
    }
    let command = KeyboardCommand(
      id: UUID().uuidString.lowercased(), kind: kind, jobId: jobId, language: language,
      modelId: selectedModelId, sentAt: KeyboardDictationBridge.now())
    store.write(
      Array((store.commands + [command]).suffix(KeyboardDictationBridge.keptCommands)),
      KeyboardDictationBridge.commandsKey)
    KeyboardDictationBridge.post(KeyboardDictationBridge.commandNotification(group: store.group))
  }

  private func open(route: KeyPath<Configuration, String>, query: [URLQueryItem]) {
    guard let configuration,
      var components = URLComponents(string: "\(configuration.scheme)://\(configuration[keyPath: route])")
    else {
      return
    }
    components.queryItems = query.isEmpty ? nil : query
    guard let url = components.url else {
      return
    }
    var responder: UIResponder? = self
    while let current = responder {
      if let application = current as? UIApplication {
        application.open(url, options: [:], completionHandler: nil)
        return
      }
      responder = current.next
    }
  }

  // MARK: - Typing

  private func insert(_ text: String) {
    let proxy = textDocumentProxy
    let beforeContext = proxy.documentContextBeforeInput ?? ""
    let afterContext = proxy.documentContextAfterInput ?? ""
    let before = beforeContext.last
    let opensWord = text.first.map { !".,;:!?)]}…".contains($0) } ?? false
    let runsOn = before.map { !$0.isWhitespace && !"([{„“‚'\"".contains($0) } ?? false
    let inserted = runsOn && opensWord ? " \(text)" : text
    proxy.insertText(inserted)
    lastUndo = KeyboardDictationUndo(text: inserted, before: beforeContext, after: afterContext)
    keys.followCursor()
  }

  override func textDidChange(_ textInput: UITextInput?) {
    super.textDidChange(textInput)
    keys.followCursor()
  }

  private func wantsCapital() -> Bool {
    let proxy = textDocumentProxy
    switch proxy.autocapitalizationType ?? .sentences {
    case .none:
      return false
    case .allCharacters:
      return true
    case .words:
      return proxy.documentContextBeforeInput?.last.map(\.isWhitespace) ?? true
    case .sentences:
      let before = proxy.documentContextBeforeInput ?? ""
      let trimmed = before.trimmingCharacters(in: .whitespaces)
      if trimmed.isEmpty || before.hasSuffix("\n") {
        return true
      }
      return before.last == " " && ".!?".contains(trimmed.last ?? " ")
    @unknown default:
      return false
    }
  }

  @objc private func nextLanguage() {
    haptics.keyTap()
    let languages = KeyboardDictationBridge.languages
    let next = ((languages.firstIndex(of: language) ?? 0) + 1) % languages.count
    language = languages[next]
    store?.write(language, KeyboardDictationBridge.languageKey)
    render()
  }

  @objc private func nextCloudModel() {
    guard !cloudModels.isEmpty else {
      return
    }
    haptics.keyTap()
    let ids: [String?] = [nil] + cloudModels.map(\.id)
    let currentIndex = ids.firstIndex(where: { $0 == selectedModelId }) ?? 0
    let nextModelId = ids[(currentIndex + 1) % ids.count]
    selectedModelId = nextModelId
    if let nextModelId {
      store?.write(nextModelId, KeyboardDictationBridge.cloudModelIdKey)
    } else {
      store?.remove(KeyboardDictationBridge.cloudModelIdKey)
    }
    render()
  }

  @objc private func compactSpaceTapped() {
    haptics.keyTap()
    textDocumentProxy.insertText(" ")
  }

  @objc private func compactDeleteTapped() {
    haptics.keyTap()
    textDocumentProxy.deleteBackward()
  }

  @objc private func compactReturnTapped() {
    haptics.keyTap()
    textDocumentProxy.insertText("\n")
  }

  private func languageName(_ code: String) -> String {
    guard code != "auto" else {
      return strings.languageAuto
    }
    let own = Locale(identifier: code)
    return own.localizedString(forLanguageCode: code)?.capitalized(with: own) ?? code
  }

  // MARK: - Darwin notifications

  private func startObserving(group: String) {
    guard !observing else {
      return
    }
    observing = true
    CFNotificationCenterAddObserver(
      CFNotificationCenterGetDarwinNotifyCenter(),
      Unmanaged.passUnretained(self).toOpaque(),
      { _, observer, _, _, _ in
        guard let observer else {
          return
        }
        let keyboard = Unmanaged<KeyboardViewController>.fromOpaque(observer).takeUnretainedValue()
        DispatchQueue.main.async { keyboard.render() }
      },
      KeyboardDictationBridge.snapshotNotification(group: group) as CFString,
      nil, .deliverImmediately)
  }

  private func stopObserving() {
    guard observing else {
      return
    }
    observing = false
    CFNotificationCenterRemoveEveryObserver(
      CFNotificationCenterGetDarwinNotifyCenter(), Unmanaged.passUnretained(self).toOpaque())
  }

  deinit {
    CFNotificationCenterRemoveEveryObserver(
      CFNotificationCenterGetDarwinNotifyCenter(), Unmanaged.passUnretained(self).toOpaque())
  }

  // MARK: - Layout

  private static func readConfiguration() -> Configuration? {
    guard let info = Bundle.main.infoDictionary,
      let group = info["StellaAppGroup"] as? String,
      let scheme = info["StellaAppScheme"] as? String,
      let dictateRoute = info["StellaKeyboardDictateRoute"] as? String,
      let setupRoute = info["StellaKeyboardSetupRoute"] as? String
    else {
      return nil
    }
    return Configuration(
      group: group, scheme: scheme, dictateRoute: dictateRoute, setupRoute: setupRoute)
  }

  private static let functionKey = UIColor { traits in
    traits.userInterfaceStyle == .dark
      ? UIColor(white: 0.27, alpha: 1)
      : UIColor(red: 0.67, green: 0.69, blue: 0.73, alpha: 1)
  }

  private static func compactKey(title: String? = nil, symbol: String? = nil) -> UIButton {
    var config = UIButton.Configuration.filled()
    config.baseBackgroundColor = functionKey
    config.baseForegroundColor = .label
    config.cornerStyle = .medium
    config.title = title
    config.image = symbol.flatMap { UIImage(systemName: $0) }
    return UIButton(configuration: config)
  }

  private func layout() {
    statusLabel.font = .preferredFont(forTextStyle: .footnote)
    statusLabel.textColor = .secondaryLabel
    statusLabel.numberOfLines = 2
    statusLabel.adjustsFontSizeToFitWidth = true
    statusLabel.minimumScaleFactor = 0.8

    var action = UIButton.Configuration.tinted()
    action.cornerStyle = .capsule
    action.buttonSize = .small
    actionButton.configuration = action
    actionButton.isHidden = true
    actionButton.setContentHuggingPriority(.required, for: .horizontal)
    actionButton.setContentCompressionResistancePriority(.required, for: .horizontal)
    actionButton.addTarget(self, action: #selector(actionTapped), for: .touchUpInside)

    let top = UIStackView(arrangedSubviews: [statusLabel, actionButton])
    top.spacing = 8
    top.alignment = .center
    top.heightAnchor.constraint(greaterThanOrEqualToConstant: 34).isActive = true

    var mic = UIButton.Configuration.filled()
    mic.cornerStyle = .large
    micButton.configuration = mic
    micButton.addTarget(self, action: #selector(micDown), for: .touchDown)
    micButton.addTarget(self, action: #selector(micUp), for: [.touchUpInside, .touchUpOutside])
    micButton.addTarget(self, action: #selector(micUp), for: .touchCancel)
    micButton.heightAnchor.constraint(equalToConstant: 48).isActive = true

    waveform.translatesAutoresizingMaskIntoConstraints = false
    waveform.isHidden = true
    micButton.addSubview(waveform)

    spinner.translatesAutoresizingMaskIntoConstraints = false
    spinner.hidesWhenStopped = true
    spinner.color = .white
    micButton.addSubview(spinner)
    NSLayoutConstraint.activate([
      waveform.trailingAnchor.constraint(equalTo: micButton.trailingAnchor, constant: -14),
      waveform.centerYAnchor.constraint(equalTo: micButton.centerYAnchor),
      spinner.trailingAnchor.constraint(equalTo: micButton.trailingAnchor, constant: -16),
      spinner.centerYAnchor.constraint(equalTo: micButton.centerYAnchor),
    ])

    keys.haptics = haptics
    keys.nextKeyboardButton.addTarget(
      self, action: #selector(handleInputModeList(from:with:)), for: .allTouchEvents)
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
    keys.textBeforeCursor = { [weak self] in
      self?.textDocumentProxy.documentContextBeforeInput ?? ""
    }
    keys.wantsCapital = { [weak self] in
      self?.wantsCapital() ?? false
    }

    var languageKey = UIButton.Configuration.filled()
    languageKey.baseBackgroundColor = Self.functionKey
    languageKey.baseForegroundColor = .label
    languageKey.cornerStyle = .medium
    languageButton.configuration = languageKey
    languageButton.accessibilityLabel = strings.language
    languageButton.addTarget(self, action: #selector(nextLanguage), for: .touchUpInside)
    languageButton.widthAnchor.constraint(equalToConstant: 52).isActive = true

    var modelKey = UIButton.Configuration.filled()
    modelKey.baseBackgroundColor = Self.functionKey
    modelKey.baseForegroundColor = .label
    modelKey.cornerStyle = .medium
    modelKey.buttonSize = .small
    modelKey.titleTextAttributesTransformer = UIConfigurationTextAttributesTransformer {
      var attributes = $0
      attributes.font = .systemFont(ofSize: 12, weight: .medium)
      return attributes
    }
    modelButton.configuration = modelKey
    modelButton.accessibilityLabel = strings.model
    modelButton.addTarget(self, action: #selector(nextCloudModel), for: .touchUpInside)
    modelButton.setContentHuggingPriority(.required, for: .horizontal)
    modelButton.setContentCompressionResistancePriority(.defaultHigh, for: .horizontal)
    modelButton.isHidden = true

    let dictation = UIStackView(arrangedSubviews: [languageButton, micButton, modelButton])
    dictation.spacing = 6

    // Compact utility row shown only in Dictation bar mode.
    compactNextKeyboardButton.configuration = Self.compactKey(symbol: "globe").configuration
    compactNextKeyboardButton.accessibilityLabel = strings.nextKeyboard
    compactNextKeyboardButton.addTarget(
      self, action: #selector(handleInputModeList(from:with:)), for: .allTouchEvents)
    compactNextKeyboardButton.widthAnchor.constraint(equalToConstant: 44).isActive = true

    let compactSpace = Self.compactKey(title: strings.space)
    compactSpace.addTarget(self, action: #selector(compactSpaceTapped), for: .touchUpInside)

    let compactDelete = Self.compactKey(symbol: "delete.left")
    compactDelete.accessibilityLabel = strings.delete
    compactDelete.addTarget(self, action: #selector(compactDeleteTapped), for: .touchUpInside)
    compactDelete.widthAnchor.constraint(equalToConstant: 48).isActive = true

    let compactReturn = Self.compactKey(symbol: "return")
    compactReturn.accessibilityLabel = strings.newLine
    compactReturn.addTarget(self, action: #selector(compactReturnTapped), for: .touchUpInside)
    compactReturn.widthAnchor.constraint(equalToConstant: 72).isActive = true

    compactBar.axis = .horizontal
    compactBar.spacing = 6
    compactBar.addArrangedSubview(compactNextKeyboardButton)
    compactBar.addArrangedSubview(compactSpace)
    compactBar.addArrangedSubview(compactDelete)
    compactBar.addArrangedSubview(compactReturn)
    compactBar.heightAnchor.constraint(equalToConstant: 42).isActive = true
    compactBar.isHidden = true

    let stack = UIStackView(arrangedSubviews: [top, dictation, compactBar, keys])
    stack.axis = .vertical
    stack.spacing = 8
    stack.translatesAutoresizingMaskIntoConstraints = false
    view.addSubview(stack)
    let height = view.heightAnchor.constraint(equalToConstant: Self.fullKeyboardHeight)
    height.priority = .defaultHigh
    heightConstraint = height
    NSLayoutConstraint.activate([
      height,
      stack.leadingAnchor.constraint(equalTo: view.leadingAnchor, constant: 6),
      stack.trailingAnchor.constraint(equalTo: view.trailingAnchor, constant: -6),
      stack.topAnchor.constraint(equalTo: view.topAnchor, constant: 6),
      stack.bottomAnchor.constraint(equalTo: view.safeAreaLayoutGuide.bottomAnchor, constant: -4),
    ])
  }
}
