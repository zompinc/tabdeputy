// Globals the extension's scripts use beyond the DOM and `chrome` types, and
// what they add to built-in interfaces.

// browser-shim.ts makes Chromium's `chrome` available as `browser`, the name
// Firefox uses, and the code calls only what both provide or checks first.
declare var browser: typeof chrome;

// Firefox-only calls, each checked for before use.
declare namespace chrome.runtime {
  const getBrowserInfo:
    | undefined
    | (() => Promise<{ name: string; vendor: string; version: string }>);
  const getFrameId: undefined | ((target: unknown) => number);
}

// A tool error is an Error with these, as toolError() builds it.
interface Error {
  code?: string;
  retryable?: boolean;
  recoveryAction?: string;
}

interface Navigator {
  userAgentData?: { brands?: { brand: string; version: string }[] };
}

// What the content scripts hang on the page's window: the isolated world's
// namespace, and the page-world interceptors' entry points and load guards.
interface Window {
  // Firefox only: where the viewport sits on screen, in CSS pixels.
  mozInnerScreenX?: number;
  mozInnerScreenY?: number;
  __mcpConsoleInterceptorLoaded?: boolean;
  __mcpDialogInterceptorLoaded?: boolean;
  __mcpFileDropLoaded?: boolean;
  __mcpNetworkInterceptorLoaded?: boolean;
  __mcpPopupInterceptorLoaded?: boolean;
  __mcpTraceInterceptorLoaded?: boolean;
  __mcpRecordTraceEvent?: (
    type: string,
    data: object,
    timestamp?: number,
  ) => void;
  __mcpGetConsoleMessages?: (params?: any) => unknown[];
  __mcpGetNetworkRequests?: (params?: any) => unknown[];
  __mcpHandleDialog?: (params?: any) => unknown;
  __mcpGetPendingDialogs?: () => unknown[];
  __mcpStartTrace?: (params?: any) => unknown;
  __mcpStopTrace?: (params?: any) => unknown;
}

interface XMLHttpRequest {
  __mcpMeta?: any;
}
