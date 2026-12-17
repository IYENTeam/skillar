# PR #220: mobile dashboard bottom nav on its first frame

Built from `c2322433c653b0212a21dcf82e80fc495fe07e9b`. Chromium headless shell 159.0.8154.6, 390 x 844 CSS px, `/sessions/`, fresh context, cache disabled, mocked account/API. The compiled CSS response disables the blur `@supports` rule before navigation. This simulates unsupported blur; it is not a test in a natively unsupported browser.

CDP `Target.createTarget(enableBeginFrameControl: true)` and `HeadlessExperimental.beginFrame` manually drive the compositor, requesting PNG on each frame. In both runs, frame 0 is the last changed image before the bar is present. Requests 1-3 reported `hasDamage: false` and produced no changed frame. Frame 4 is the next changed image and the first containing the bar. The `before` capture is the blank page surface; the dashboard and bottom bar appear together on `first` in these runs. This is a frame-order test, not a load-time measurement.

| Theme | Last changed frame without bar | First with bar | Frame log |
| --- | --- | --- | --- |
| Light | [Before](light/before.png) | [First](light/first.png) | [CDP results](light/frames.json) |
| Dark | [Before](dark/before.png) | [First](dark/first.png) | [CDP results](dark/frames.json) |

Pixel samples at (200,781), (137,810), (10,812), and (100,784) all match the opaque fallback color in the first visible PNG: light `#fafbf6`, dark `#22271f`. The same points in the preceding image are white in light mode and `#121212` in dark mode. The computed `backgroundColor` was the matching opaque RGB value and `backdropFilter` was `none` immediately after frame 4. [Probe source](probe.mjs).
