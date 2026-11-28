# Local LXGW WenKai Screen assets

The font files and unicode ranges come from `lxgw-wenkai-screen-webfont@1.7.0`.
The 14 existing startup subsets remain unchanged. The supplementary stylesheet
contains the other 83 faces and uses same-origin `/fonts/` URLs. All 97 faces
are loaded on demand through `unicode-range`; the service worker keeps this
asset group lazy, so installing/updating the application does not prefetch
these files.

Package: https://registry.npmjs.org/lxgw-wenkai-screen-webfont/-/lxgw-wenkai-screen-webfont-1.7.0.tgz
npm integrity: sha512-xvfF4V26Mb335xKg3uxljz+V2nq4F5ek0ku9pmyKgT0Dzo/d2rHi7WpnqgvM9mlXAcAKOrxrcDmUZiIs/ZQ9bQ==
Font license: `OFL.txt`; package license: `LICENSE.lxgw-wenkai-screen.txt`.

The WOFF2 payloads are copied without modification. No runtime font request
requires a CDN or an npm service. System fonts remain available while a glyph
subset is loading or the network is unavailable.
