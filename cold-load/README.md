# PR #220 cold-load filmstrips (`c232243`)

Chromium Headless 159.0.8154.6, fresh browser context per navigation, cache and service workers disabled, CPU throttled 4x, local build with synthetic account and mocked API. The HTTP server makes the built CSS `@supports (backdrop-filter: blur(1px))` condition false before any page CSS arrives. Chromium still supports blur natively; this probe does not certify behavior on an actually unsupported browser.

Each row contains CDP compositor screenshots in timestamp order. `00` is the blank pre-navigation frame; `01` is the first capture near `firstPaint` (within 1.4 ms in these samples). `timings.json` contains trace timestamps (microseconds), paint events and computed styles measured after render. The screenshots are sampled, not every compositor frame.

| Route / viewport | Light | Dark |
|---|---|---|
| Dashboard / 390 | [Frames](sessions-390-light) | [Frames](sessions-390-dark) |
| Dashboard / 1440 | [Frames](sessions-1440-light) | [Frames](sessions-1440-dark) |
| Search settings / 390 | [Frames](dashboard-390-light) | [Frames](dashboard-390-dark) |
| Search settings / 1440 | [Frames](dashboard-1440-light) | [Frames](dashboard-1440-dark) |

The top bar shows the expected fallback color in the first contentful frame in all eight cases. In 390px dark search settings, the first paint is a background-only frame; the first contentful frame follows about 109 ms later and shows the fallback. The 390px dashboard bottom navigation mounts later than the top bar. Its computed background is opaque with blur off after mount, but the sampled filmstrip does not independently establish its surface opacity at the first frame in which it appears. Do not treat this as a full first-frame pass for both navigation surfaces.

[Raw timings](results.log) and [JPEG color samples](pixels.log). Each sample is the percentage of interior pixels within four RGB levels of the expected fallback color; foreground, borders and compression can change the ratio. Color match is corroborating evidence, not a direct measurement of alpha.
