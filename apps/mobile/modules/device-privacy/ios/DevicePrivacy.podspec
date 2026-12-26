Pod::Spec.new do |s|
  s.name           = 'DevicePrivacy'
  s.version        = '1.0.0'
  s.summary        = 'Biometric app lock and App Switcher privacy blur.'
  s.description    = 'Protects privileged workspace screens with Face ID, Touch ID or passcode and hides content from iOS multitasking snapshots.'
  s.author         = ''
  s.homepage       = 'https://stll.app'
  s.platforms      = { :ios => '26.0' }
  s.source         = { git: '' }
  s.static_framework = true
  s.pod_target_xcconfig = { 'SWIFT_TREAT_WARNINGS_AS_ERRORS' => 'YES' }

  s.dependency 'ExpoModulesCore'

  s.source_files = '**/*.swift'
  s.resource_bundles = { 'DevicePrivacyResources' => ['Resources/*.png'] }
end
