// What the content scripts share through `window.__tabdeputy`, their
// namespace in the isolated world. content-core.ts creates it; each script
// after it adds its part with `Object.assign(mcp, { ... } satisfies ...)`,
// which checks that part against this declaration.

interface Window {
  __tabdeputy?: TabdeputyContent;
}

// --- What tools pass in ---------------------------------------------

/** An element named by uid or selector (and, for some, visible text). */
type TargetParams = { uid?: string; selector?: string; text?: string };
type ClickParams = TargetParams & {
  x?: number;
  y?: number;
  doubleClick?: boolean;
  force?: boolean;
};
type TypeParams = TargetParams & { clearFirst?: boolean; submitKey?: string };
type FormParams = { fields?: Record<string, unknown> };
type SelectParams = TargetParams & { value?: unknown; label?: string };
type ScrollParams = TargetParams & {
  amount?: number | null;
  direction?: string;
};
type HoverParams = TargetParams & { x?: number; y?: number; force?: boolean };
type DragParams = {
  fromUid?: string;
  fromSelector?: string;
  toUid?: string;
  toSelector?: string;
  force?: boolean;
};
type NativePointerParams = TargetParams &
  DragParams & { x?: unknown; y?: unknown; windowVerified?: unknown };
type FindParams = { selector?: string; text?: string; role?: string };
type PageParams = {
  format?: string;
  maxChars?: number;
  maxNodes?: number;
  charsLeft?: number;
};
type WaitParams = {
  timeout?: number;
  seconds?: number;
  selector?: string;
  text?: string;
};
type TransferRef = { id: unknown };
type StageParams = TargetParams & { files?: unknown; intent?: string };
type ChunkParams = {
  transfer: TransferRef;
  file: number;
  data: unknown;
  offset: number;
};
type FilesParams = TargetParams & { transfer?: TransferRef };
type DialogParams = { action?: unknown; promptText?: unknown };
type DialogArm = { action?: unknown; promptText?: unknown };

// --- What they get back ---------------------------------------------

/** Where a pointer aims at an element, in viewport CSS pixels. */
type AimPoint = { x: number; y: number; visible: boolean };
/** A point for native input: CSS pixels, plus device pixels on Firefox. */
type ScreenPoint = {
  x: number;
  y: number;
  pageX: number;
  pageY: number;
  viewportX: number;
  viewportY: number;
  deviceX?: number;
  deviceY?: number;
};
type Bounds = { x: number; y: number; width: number; height: number };
type ElementDescription = {
  uid: string;
  tag: string;
  role?: string;
  name?: string;
  text?: string;
  id?: string;
  className?: string;
  bounds: Bounds;
};
type SnapshotNode = {
  uid: string;
  tag: string;
  role: string | null;
  value?: string;
  checked?: boolean;
  disabled?: boolean;
  selected?: boolean;
  expanded?: boolean;
  href?: string;
  frameSrc?: string;
  frameId?: number;
  childrenTruncated?: boolean;
  shadowClosed?: boolean;
  text?: string;
  name?: string;
  children?: SnapshotNode[];
  truncated?: boolean;
  budgetLeft?: { nodes: number; chars: number };
};
/**
 * An element of any kind, with what particular kinds have that is read
 * wherever an element has it.
 */
type PageElement = Element & {
  value?: unknown;
  checked?: unknown;
  disabled?: unknown;
  selected?: unknown;
  hidden?: unknown;
  href?: unknown;
  src?: string;
  alt?: unknown;
  title?: unknown;
  placeholder?: unknown;
  type?: string;
  innerText?: string;
  form?: HTMLFormElement | null;
  labels?: NodeListOf<HTMLLabelElement> | null;
  assignedNodes?: HTMLSlotElement["assignedNodes"];
  assignedElements?: HTMLSlotElement["assignedElements"];
};
type RenderedEntry = {
  element: PageElement;
  parent: RenderedEntry | null;
  order: number;
  text: string;
};
type DialogType = "alert" | "confirm" | "prompt";
/** A dialog the isolated world answered, as a read reports it. */
type IsolatedDialogAnswer = {
  handled: boolean;
  alreadyHandled: boolean;
  droppedDialogs: number;
  action?: "accept" | "dismiss";
  type?: DialogType;
  message?: string;
  defaultValue?: string | null;
  result?: string | boolean | null;
  truncated?: boolean;
};

// --- The namespace ----------------------------------------------------

interface TabdeputyContent {
  /** Which scripts have run, so a second injection does nothing. */
  loaded: Set<string>;

  // content-core.ts
  assertPageFocused: (what: string) => void;
  clipText: (text: string, max: number) => string;
  currentFrameId: () => number;
  dragEvent: (type: string, opts?: DragEventInit) => DragEvent;
  escapeCssString: (value: string) => string;
  eventInit: <T extends EventInit>(
    type: string,
    opts?: T | {},
  ) => { bubbles: boolean; cancelable: boolean; composed: boolean };
  firesKeypress: (key: string, opts: KeyboardEventInit) => boolean;
  getElementByUid: (uid: string) => Element | null | undefined;
  getUid: (element: Element) => string;
  keyboardEvent: (type: string, opts?: KeyboardEventInit) => KeyboardEvent;
  keyCode: (key: string) => string;
  mouseEvent: (type: string, opts?: MouseEventInit) => MouseEvent;
  nextRequestId: (prefix: string) => string;
  pointerEvent: (type: string, opts?: PointerEventInit) => MouseEvent;
  requestMainWorld: (
    type: string,
    params?: object,
    timeoutMs?: number,
  ) => Promise<unknown>;
  setFrameId: (id: number) => void;
  toolError: (
    code: string,
    message: string,
    retryable: boolean,
    recoveryAction: string,
  ) => Error;

  // content-snapshot.ts
  allRoots: (root?: Document | ShadowRoot) => Generator<Document | ShadowRoot>;
  deepQueryAll: (selector: string, limit?: number) => Element[];
  deepQueryFirst: (selector: string) => Element | null;
  getAccessibleName: (element: PageElement) => string | null;
  getPageText: (params?: { maxChars?: number }) => string | SnapshotNode | null;
  getRole: (element: PageElement) => string | null;
  isSensitiveInput: (element: PageElement) => boolean;
  pageShowsText: (text: string) => boolean;
  readPage: (params: PageParams) => string | SnapshotNode | null;
  renderedElements: (
    test: (element: PageElement, text: string) => unknown,
  ) => RenderedEntry[];
  renderedText: (element: Element, max: number) => string;
  takeSnapshot: (params?: PageParams) => SnapshotNode | null;
  truncateText: (text: string, max?: number) => string;

  // content-target.ts
  aimPoint: (element: Element) => AimPoint;
  /** Throws if a real pointer would miss the element; with `force`, returns a note saying why it would. */
  assertReachable: (
    element: Element,
    point: AimPoint,
    force?: boolean,
  ) => string;
  deepActiveElement: () => Element | null;
  elementAtPoint: (x: number, y: number) => Element | null;
  elementText: (element: Element, max: number) => string;
  findElements: (params: FindParams) => ElementDescription[];
  resolveElement: (params: TargetParams) => Element | null;
  scrollToTarget: (element: Element) => AimPoint;

  // content-input.ts
  clickElement: (params: ClickParams) => Promise<string>;
  formInput: (params: FormParams) => Promise<string>;
  prepareNativeInput: (params: TargetParams) => string;
  selectOption: (params: SelectParams) => string;
  typeText: (params: TypeParams) => Promise<string>;

  // content-gesture.ts
  dragElement: (params: DragParams) => Promise<string>;
  hoverElement: (params: HoverParams) => string;
  nativeKeyCheck: () => { count: number; inFrame: boolean };
  nativePointerCheck: () => { x: number; y: number; at: number } | null;
  nativePointerPoints: (params: NativePointerParams) => {
    from: ScreenPoint;
    to?: ScreenPoint;
    pageWidth?: number;
  };
  prepareNativeKey: () => string;
  pressKey: (params: { key?: unknown }) => string;
  scrollPage: (params: ScrollParams) => string;

  // content-io.ts
  addFileChunk: (params: ChunkParams) => { received: number };
  discardFiles: (params: FilesParams) => { discarded: boolean };
  dropFile: (params: FilesParams) => Promise<string>;
  elementRect: (params: TargetParams) => Promise<Bounds>;
  getConsoleMessages: (params: Record<string, unknown>) => Promise<unknown>;
  getNetworkRequests: (params: Record<string, unknown>) => Promise<unknown>;
  handleDialog: (params: DialogParams) => Promise<string>;
  stageFiles: (params: StageParams) => { transferId: string; frameId: number };
  startTrace: (params: Record<string, unknown>) => Promise<unknown>;
  stopTrace: (params: Record<string, unknown>) => Promise<unknown>;
  uploadFile: (params: FilesParams) => string;
  waitFor: (params: WaitParams) => Promise<string>;

  // dialog-interceptor.ts, when it runs in the isolated world
  armIsolatedDialog: (params: DialogArm) => void;
  takeIsolatedDialog: () => IsolatedDialogAnswer | null;
}
