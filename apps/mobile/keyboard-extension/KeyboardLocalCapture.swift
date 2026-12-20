import WebKit

/// A single, user-initiated local dictation. No external page, navigation,
/// account credentials or text-field contents enter the audio process.
@MainActor
final class KeyboardLocalCapture: NSObject, WKScriptMessageHandler, WKNavigationDelegate, WKUIDelegate {
  enum Event {
    case level(Float)
    case finished(String)
    case silence
    case unavailable
  }

  private let speech = KeyboardSpeech()
  private var page: WKWebView?
  private var callback: ((Event) -> Void)?
  private var setup: Task<Void, Never>?
  private var timeout: Task<Void, Never>?
  private var receivedAudio = false
  private static let origin = "keyboard.stella.invalid"

  func start(host: UIView, language: String, onEvent: @escaping (Event) -> Void) {
    callback = onEvent
    deadline(.seconds(90))
    setup = Task { [weak self, weak host] in
      guard let self, self.callback != nil else { return }
      let ready = await self.speech.start(language: language) { [weak self] outcome in
        switch outcome {
        case .transcription(let text): self?.finish(.finished(text))
        case .silence: self?.finish(.silence)
        case .failed: self?.finish(.unavailable)
        }
      }
      guard !Task.isCancelled, self.callback != nil else { return }
      guard ready, let host, host.window != nil else {
        self.finish(.unavailable)
        return
      }
      self.deadline(.seconds(20))
      let config = WKWebViewConfiguration()
      config.websiteDataStore = .nonPersistent()
      config.mediaTypesRequiringUserActionForPlayback = []
      config.allowsInlineMediaPlayback = true
      config.userContentController.add(self, name: "audio")
      let page = WKWebView(frame: host.bounds, configuration: config)
      self.page = page
      page.isUserInteractionEnabled = false
      page.navigationDelegate = self
      page.uiDelegate = self
      page.isOpaque = false
      page.backgroundColor = .clear
      page.scrollView.backgroundColor = .clear
      host.insertSubview(page, at: 0)
      page.loadHTMLString(Self.audioPage, baseURL: URL(string: "https://\(Self.origin)/"))
    }
  }

  func webView(_ webView: WKWebView, requestMediaCapturePermissionFor origin: WKSecurityOrigin,
               initiatedByFrame frame: WKFrameInfo, type: WKMediaCaptureType,
               decisionHandler: @escaping (WKPermissionDecision) -> Void) {
    let allowed = webView === page && frame.isMainFrame && type == .microphone
      && origin.host == Self.origin && origin.protocol == "https"
    decisionHandler(allowed ? .prompt : .deny)
  }

  func webViewWebContentProcessDidTerminate(_ webView: WKWebView) {
    if webView === page { finish(.unavailable) }
  }

  func userContentController(_ controller: WKUserContentController, didReceive message: WKScriptMessage) {
    guard let page, message.webView === page, message.frameInfo.isMainFrame else { return }
    guard let block = message.body as? [String: Any], let rate = block["rate"] as? Double,
      let data = block["samples"] as? String, data.utf8.count <= 12_000,
      let bytes = Data(base64Encoded: data), bytes.count == 2048 * MemoryLayout<Float>.size
    else {
      finish(.unavailable)
      return
    }
    let samples = bytes.withUnsafeBytes { Array($0.bindMemory(to: Float.self)) }
    if !receivedAudio {
      receivedAudio = true
      deadline(.seconds(55))
    }
    speech.append(samples: samples, sampleRate: rate)
    let peak = samples.reduce(Float.zero) { max($0, abs($1)) }
    callback?(.level(min(1, peak * 4)))
  }

  private func deadline(_ duration: Duration) {
    timeout?.cancel()
    timeout = Task { [weak self] in
      try? await Task.sleep(for: duration)
      guard !Task.isCancelled, let self else { return }
      if self.receivedAudio { self.stop() } else { self.finish(.unavailable) }
    }
  }

  func stop() {
    closePage()
    speech.stop()
  }

  func cancel() {
    callback = nil
    setup?.cancel()
    setup = nil
    closePage()
    speech.cancel()
  }

  private func finish(_ event: Event) {
    let deliver = callback
    cancel()
    deliver?(event)
  }

  private func closePage() {
    timeout?.cancel()
    guard let page else { return }
    self.page = nil
    page.configuration.userContentController.removeScriptMessageHandler(forName: "audio")
    page.setMicrophoneCaptureState(.none, completionHandler: nil)
    page.evaluateJavaScript("window.release?.()", completionHandler: nil)
    page.removeFromSuperview()
  }

  private static let audioPage = """
    <!doctype html>
    <meta http-equiv="Content-Security-Policy" content="default-src 'none'; script-src 'unsafe-inline'; base-uri 'none'">
    <script>
    (async () => {
      const send = value => window.webkit.messageHandlers.audio.postMessage(value);
      let stream, context, closed = false;
      window.release = () => {
        closed = true;
        stream?.getTracks().forEach(track => track.stop());
        context?.close();
      };
      try {
        stream = await navigator.mediaDevices.getUserMedia({ audio: true });
        if (closed) return window.release();
        stream.getAudioTracks()[0].onended = () => send(null);
        context = new AudioContext();
        const source = context.createMediaStreamSource(stream);
        const sink = context.createScriptProcessor(2048, 1, 1);
        sink.onaudioprocess = ({inputBuffer}) => {
          if (closed) return;
          const bytes = new Uint8Array(inputBuffer.getChannelData(0).buffer);
          send({ rate: context.sampleRate, samples: btoa(String.fromCharCode(...bytes)) });
        };
        source.connect(sink);
        sink.connect(context.destination);
        await context.resume();
      } catch {
        window.release();
        send(null);
      }
    })();
    </script>
    """
}
