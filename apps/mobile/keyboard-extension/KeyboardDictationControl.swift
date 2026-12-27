import UIKit

/// The microphone key: tap or hold to dictate, through the app when its session is cold.
extension KeyboardViewController {
  @objc func micDown() {
    notice = nil
    noticeTimer?.invalidate()
    holdTimer?.invalidate()
    holding = false
    stopOnRelease = false

    guard mode == .ready else {
      return
    }
    holdTimer = Timer.scheduledTimer(
      withTimeInterval: Self.holdToTalk, repeats: false
    ) { [weak self] _ in
      guard let self, self.mode == .ready else {
        return
      }
      self.holding = true
      self.stopOnRelease = true
      self.startInBackground()
    }
  }

  @objc func micUpInside() {
    holdTimer?.invalidate()
    holdTimer = nil
    if holding {
      holding = false
      if stopOnRelease, let jobId = pendingJob {
        haptics.dictationStop()
        send(.stop, jobId: jobId)
        render()
      }
      stopOnRelease = false
      return
    }
    switch mode {
    case .noFullAccess:
      haptics.keyTap()
      open(route: \.setupRoute, query: [])
    case .cold:
      haptics.keyTap()
      showNotice(.offerApp)
      render()
    case .stalled:
      startThroughApp()
    case .ready:
      haptics.dictationStart()
      startInBackground()
    case .recording:
      if let jobId = pendingJob {
        haptics.dictationStop()
        send(.stop, jobId: jobId)
        render()
      }
    case .starting, .transcribing:
      break
    }
  }

  @objc func micCancel() {
    holdTimer?.invalidate()
    holdTimer = nil
    if holding, let jobId = pendingJob {
      holding = false
      haptics.dictationStop()
      send(.stop, jobId: jobId)
      render()
    }
    holding = false
    stopOnRelease = false
  }

  private func startInBackground() {
    let jobId = UUID().uuidString.lowercased()
    insertionTarget = (jobId, textDocumentProxy.documentIdentifier)
    pendingJob = jobId
    pendingSince = KeyboardDictationBridge.now()
    send(.start, jobId: jobId)
    render()
  }

  @objc func startThroughApp() {
    notice = nil
    let jobId = UUID().uuidString.lowercased()
    let now = KeyboardDictationBridge.now()
    let handoff = KeyboardHandoff(
      jobId: jobId,
      language: language,
      modelId: selectedModelId,
      sentAt: now
    )
    guard store?.submit(handoff, for: .microphone) == true else {
      showNotice(.openApp)
      render()
      return
    }
    insertionTarget = (jobId, textDocumentProxy.documentIdentifier)
    pendingJob = jobId
    pendingSince = now
    var query = [
      URLQueryItem(name: "job", value: jobId),
      URLQueryItem(name: "language", value: language),
      URLQueryItem(name: "at", value: String(now)),
    ]
    if let selectedModelId {
      query.append(URLQueryItem(name: "model", value: selectedModelId))
    }
    open(route: \.dictateRoute, query: query)
    render()
  }

  @objc func cancelTapped() {
    haptics.keyTap()
    if let jobId = pendingJob {
      cancelledAt[jobId] = KeyboardDictationBridge.now()
      insertionTarget = nil
      send(.cancel, jobId: jobId)
      pendingJob = nil
    }
    render()
  }

  func send(_ kind: KeyboardCommandKind, jobId: String) {
    guard let store else {
      return
    }
    let command = KeyboardCommand(
      id: UUID().uuidString.lowercased(), sessionId: sessionId, kind: kind, jobId: jobId,
      language: language,
      modelId: selectedModelId, sentAt: KeyboardDictationBridge.now()
    )
    store.write(
      Array((store.commands + [command]).suffix(KeyboardDictationBridge.keptCommands)),
      KeyboardDictationBridge.commandsKey
    )
    KeyboardDictationBridge.post(KeyboardDictationBridge.commandNotification(group: store.group))
  }

  func open(route: KeyPath<Configuration, String>, query: [URLQueryItem]) {
    let job = pendingJob
    let failed = { [weak self] in
      guard let self, self.pendingJob == job else { return }
      if let job, self.store?.pending(KeyboardHandoff.self, for: .microphone)?.jobId == job {
        self.store?.consume(.microphone)
      }
      self.pendingJob = nil
      self.showNotice(.openApp)
      self.render()
    }
    guard let configuration,
          var components =
          URLComponents(string: "\(configuration.scheme)://\(configuration[keyPath: route])")
    else {
      failed()
      return
    }
    components.queryItems = query.isEmpty ? nil : query
    guard let url = components.url else {
      failed()
      return
    }
    var responder: UIResponder? = self
    while let current = responder {
      if let application = current as? UIApplication {
        application.open(url, options: [:]) { opened in
          if !opened { failed() }
        }
        return
      }
      responder = current.next
    }
    failed()
  }
}
