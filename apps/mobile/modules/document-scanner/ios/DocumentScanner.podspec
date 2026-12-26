Pod::Spec.new do |s|
  s.name           = 'DocumentScanner'
  s.version        = '1.0.0'
  s.summary        = 'Scans paper with the system document camera and binds the pages into a PDF.'
  s.description    = 'Presents the VisionKit document camera, keeps each scanned page as an image, and binds the pages into one PDF on request.'
  s.author         = ''
  s.homepage       = 'https://stll.app'
  s.platforms      = { :ios => '26.0' }
  s.source         = { git: '' }
  s.static_framework = true
  s.pod_target_xcconfig = { 'SWIFT_TREAT_WARNINGS_AS_ERRORS' => 'YES' }

  s.dependency 'ExpoModulesCore'

  s.frameworks = 'VisionKit', 'CoreGraphics'
  s.source_files = '**/*.swift'
end
