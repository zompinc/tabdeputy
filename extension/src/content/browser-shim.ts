"use strict";

// MCPSafari's scripts call the WebExtension API as `browser`, which Firefox
// provides and Chromium names `chrome`. Loaded first in every context.
globalThis.browser ??= globalThis.chrome;
