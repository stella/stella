Pod::Spec.new do |s|
  s.name           = 'TimerActions'
  s.version        = '1.0.0'
  s.summary        = 'Lock Screen timer buttons.'
  s.description    = 'Pauses and resumes the timer a Live Activity shows when its button is tapped, even with the app closed.'
  s.author         = ''
  s.homepage       = 'https://stll.app'
  s.platforms      = { :ios => '26.0' }
  s.source         = { git: '' }
  s.static_framework = true
  s.pod_target_xcconfig = { 'SWIFT_TREAT_WARNINGS_AS_ERRORS' => 'YES' }

  s.dependency 'ExpoModulesCore'

  s.source_files = '**/*.swift'
end
