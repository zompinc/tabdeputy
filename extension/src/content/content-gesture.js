/**
 * Gestures and keys: scrolling, key presses, hover, drag, and the
 * measurements the native pointer path needs.
 */

(() => {
    const mcp = window.__tabdeputy;
    if (!mcp || mcp.loaded.has("gesture")) return;
    mcp.loaded.add("gesture");
    const { aimPoint, allRoots, assertPageFocused, assertReachable, deepActiveElement, dragEvent, elementAtPoint, firesKeypress, keyboardEvent, keyCode, mouseEvent, pointerEvent, resolveElement, scrollToTarget, toolError } = mcp;

    /**
     * @typedef {{ uid?: string, selector?: string, text?: string }} TargetParams
     * @typedef {TargetParams & { amount?: number | null, direction?: string }} ScrollParams
     * @typedef {TargetParams & { x?: number, y?: number, force?: boolean }} HoverParams
     * @typedef {{ fromUid?: string, fromSelector?: string, toUid?: string, toSelector?: string, force?: boolean }} DragParams
     * @typedef {TargetParams & DragParams & { x?: unknown, y?: unknown, windowVerified?: unknown }} NativePointerParams
     * @typedef {{ x: number, y: number, visible: boolean }} AimPoint
     * @typedef {{
     *   x: number,
     *   y: number,
     *   pageX: number,
     *   pageY: number,
     *   viewportX: number,
     *   viewportY: number,
     *   deviceX?: number,
     *   deviceY?: number,
     * }} ScreenPoint
     */

    // --- Scroll ------------------------------------------------------

    /** @param {ScrollParams} params */
    function scrollPage(params) {
        /** @type {Window | Element | null} */
        let target = window;
        if (params.uid || params.selector) {
            target = /** @type {Element | null} */ (resolveElement(params));
            if (!target) throw new Error("Scroll target not found");
        }

        // Explicit null check: `amount: 0` is a caller-meant no-op, not "unset".
        const amount = params.amount == null ? window.innerHeight * 0.8 : params.amount;
        /** @type {Record<string, { top: number, left: number }>} */
        const directionMap = {
            up: { top: -amount, left: 0 },
            down: { top: amount, left: 0 },
            left: { top: 0, left: -amount },
            right: { top: 0, left: amount },
        };

        const scroll = directionMap[/** @type {string} */ (params.direction)];
        if (!scroll) {
            throw toolError(
                "invalid_input",
                `scroll requires direction up, down, left, or right; received ${params.direction}`,
                false,
                "fix_input"
            );
        }

        // Instant, because the tool answers as soon as this returns: a smooth
        // scroll is still moving then, so the next read, or a `click` aimed by
        // a position measured mid-scroll, would see a page that has not arrived.
        target.scrollBy({ ...scroll, behavior: "instant" });

        return `Scrolled ${params.direction} by ${amount}px`;
    }

    // --- Press Key ---------------------------------------------------

    // The parts of a key combination, the key last. A `+` separates two parts
    // only once there is a part before it, as Playwright reads a combination,
    // so `+` alone and the last `+` of `Meta++` are the key, and a trailing one
    // leaves an empty key. The server reads native combinations the same way.
    /** @param {string} keyString */
    function keyParts(keyString) {
        /** @type {string[]} */
        const parts = [];
        let building = "";
        for (const char of keyString) {
            if (char === "+" && building) {
                parts.push(building);
                building = "";
            } else {
                building += char;
            }
        }
        parts.push(building);
        return parts;
    }

    /** @param {{ key?: unknown }} params */
    function pressKey(params) {
        const keyString = params.key;
        const parts = typeof keyString === "string" ? keyParts(keyString) : [];
        const key = parts.pop();
        if (!key) {
            throw toolError(
                "invalid_input",
                "press_key requires a non-empty key such as Enter, Tab, or Meta+a",
                false,
                "fix_input"
            );
        }
        const modifiers = parts.map((m) => m.toLowerCase());

        const eventOpts = {
            key,
            code: keyCode(key),
            ctrlKey: modifiers.includes("control") || modifiers.includes("ctrl"),
            shiftKey: modifiers.includes("shift"),
            altKey: modifiers.includes("alt") || modifiers.includes("option"),
            metaKey: modifiers.includes("meta") || modifiers.includes("command") || modifiers.includes("cmd"),
        };

        const target = deepActiveElement() || document.body;
        target.dispatchEvent(keyboardEvent("keydown", eventOpts));
        if (firesKeypress(key, eventOpts)) {
            target.dispatchEvent(keyboardEvent("keypress", eventOpts));
        }
        target.dispatchEvent(keyboardEvent("keyup", eventOpts));

        return `Pressed ${keyString}`;
    }

    // --- Hover -------------------------------------------------------

    /** @param {HoverParams} params */
    function hoverElement(params) {
        /** @type {Element | null} */
        let el = null;
        let x, y;
        if (params.x !== undefined && params.y !== undefined) {
            el = /** @type {Element | null} */ (elementAtPoint(params.x, params.y));
            if (!el) {
                throw toolError(
                    "target_not_found",
                    `No element at coordinates (${params.x}, ${params.y})`,
                    false,
                    "take_snapshot"
                );
            }
            // elementFromPoint already proved the point is visible; scrolling
            // would move the element out from under the requested coordinates.
            x = params.x;
            y = params.y;
        } else {
            el = /** @type {Element | null} */ (resolveElement(params));
            if (!el) {
                throw toolError(
                    "invalid_input",
                    "hover requires uid, selector, text, or x and y",
                    false,
                    "fix_input"
                );
            }
            const point = scrollToTarget(el);
            if (!params.force) assertReachable(el, point);
            ({ x, y } = point);
        }

        const eventOpts = {
            view: window,
            clientX: x,
            clientY: y,
            button: 0,
            buttons: 0,
        };
        const pointerOpts = { ...eventOpts, pointerId: 1, pointerType: "mouse", isPrimary: true };

        // Real pointer order: pointer family first, over before enter. The enter
        // events neither bubble nor can be cancelled, which the event helpers
        // apply: a bubbling one would fire an ancestor's listener for every
        // child the pointer crossed.
        el.dispatchEvent(pointerEvent("pointerover", pointerOpts));
        el.dispatchEvent(pointerEvent("pointerenter", pointerOpts));
        el.dispatchEvent(mouseEvent("mouseover", eventOpts));
        el.dispatchEvent(mouseEvent("mouseenter", eventOpts));
        el.dispatchEvent(pointerEvent("pointermove", pointerOpts));
        el.dispatchEvent(mouseEvent("mousemove", eventOpts));

        return `Hovered over <${el.tagName.toLowerCase()}> (synthetic events; CSS :hover is not applied)`;
    }

    // --- Drag --------------------------------------------------------

    /** @param {DragParams} params */
    async function dragElement(params) {
        const fromEl = /** @type {Element | null} */ (resolveElement({
            uid: params.fromUid,
            selector: params.fromSelector,
        }));
        const toEl = /** @type {Element | null} */ (resolveElement({
            uid: params.toUid,
            selector: params.toSelector,
        }));

        if (!fromEl || !toEl) {
            throw toolError(
                "invalid_input",
                "drag requires fromUid or fromSelector, and toUid or toSelector",
                false,
                "fix_input"
            );
        }

        // One gesture has to reach both ends, so both are scrolled to before
        // either is measured. The destination uses "nearest" so that a target
        // already on screen does not move the source back off it.
        fromEl.scrollIntoView({ behavior: "instant", block: "center" });
        toEl.scrollIntoView({ behavior: "instant", block: "nearest", inline: "nearest" });
        const from = /** @type {AimPoint} */ (aimPoint(fromEl));
        const to = /** @type {AimPoint} */ (aimPoint(toEl));
        if (!params.force) {
            assertReachable(fromEl, from);
            assertReachable(toEl, to);
        }

        const { x: fromX, y: fromY } = from;
        const { x: toX, y: toY } = to;

        const baseOpts = { view: window };
        const pointerBase = { ...baseOpts, pointerId: 1, pointerType: "mouse", isPrimary: true };

        let mutated = false;
        const observer = new MutationObserver((records) => {
            if (records.length > 0) mutated = true;
        });
        // Observing the document does not reach into shadow roots, so each open
        // one is observed as well: a list that reorders itself inside its own
        // root reacted to the drag all the same.
        for (const root of allRoots()) {
            observer.observe(root === document ? (document.body || document.documentElement) : root, {
                childList: true,
                subtree: true,
                attributes: true,
                characterData: true,
            });
        }

        // The observer watches the whole page, so it has to come back off again
        // on every exit path, not just the expected one.
        /** @type {MutationRecord[]} */
        let pending = [];
        try {
            fromEl.dispatchEvent(pointerEvent("pointerdown", { ...pointerBase, clientX: fromX, clientY: fromY, button: 0, buttons: 1 }));
            fromEl.dispatchEvent(mouseEvent("mousedown", { ...baseOpts, clientX: fromX, clientY: fromY, button: 0, buttons: 1 }));

            // Distance-threshold drag libraries (dnd-kit PointerSensor) only start
            // a drag after real movement; a single jump at the source never begins one.
            const dataTransfer = new DataTransfer();
            const steps = 8;
            for (let i = 1; i <= steps; i++) {
                const x = fromX + ((toX - fromX) * i) / steps;
                const y = fromY + ((toY - fromY) * i) / steps;
                fromEl.dispatchEvent(pointerEvent("pointermove", { ...pointerBase, clientX: x, clientY: y, button: 0, buttons: 1 }));
                fromEl.dispatchEvent(mouseEvent("mousemove", { ...baseOpts, clientX: x, clientY: y, button: 0, buttons: 1 }));
                if (i === 1) {
                    fromEl.dispatchEvent(dragEvent("dragstart", { ...baseOpts, clientX: fromX, clientY: fromY, dataTransfer }));
                }
                await new Promise((resolve) => setTimeout(resolve, 25));
            }

            toEl.dispatchEvent(dragEvent("dragenter", { ...baseOpts, clientX: toX, clientY: toY, dataTransfer }));
            toEl.dispatchEvent(dragEvent("dragover", { ...baseOpts, clientX: toX, clientY: toY, dataTransfer }));
            toEl.dispatchEvent(dragEvent("drop", { ...baseOpts, clientX: toX, clientY: toY, dataTransfer }));
            toEl.dispatchEvent(pointerEvent("pointerup", { ...pointerBase, clientX: toX, clientY: toY, button: 0, buttons: 0 }));
            toEl.dispatchEvent(mouseEvent("mouseup", { ...baseOpts, clientX: toX, clientY: toY, button: 0, buttons: 0 }));
            fromEl.dispatchEvent(dragEvent("dragend", { ...baseOpts, clientX: toX, clientY: toY, dataTransfer }));

            // A gesture nothing reacted to is a silent no-op: give the page a
            // frame to respond, then fail rather than claim a drag that never started.
            await new Promise((resolve) => setTimeout(resolve, 50));
            pending = observer.takeRecords();
        } finally {
            observer.disconnect();
        }

        if (!mutated && pending.length === 0) {
            throw toolError(
                "input_not_applied",
                `Drag from <${fromEl.tagName.toLowerCase()}> to <${toEl.tagName.toLowerCase()}> produced no DOM change; the page may not have recognized the synthetic gesture`,
                false,
                "use_native_input"
            );
        }

        return `Dragged <${fromEl.tagName.toLowerCase()}> to <${toEl.tagName.toLowerCase()}>`;
    }

    // --- Native Pointer ----------------------------------------------

    // CGEvent posts in global screen points, and x/y below are the old guess at
    // them: Safari's only side chrome is the left sidebar, so the full
    // outerWidth-innerWidth difference sits on the left of the content area.
    // But Safari measures screenY from the top of the window's own display, so
    // on a second display that isn't level with the main one that guess is off
    // by the difference. pageX/pageY are the point on the page, and the server
    // places them from where Accessibility shows the page, which is right on
    // every display. They are CSS pixels, which Safari draws larger or smaller
    // at the zoom it remembers for each website, so pageWidth, the page's width
    // in CSS pixels, goes with them for the server to scale them by the zoom.
    // The x/y guess assumes 100% zoom.
    /** @param {NativePointerParams} params */
    function nativePointerPoints(params) {
        // The points are screen coordinates, so a Safari window that is not the
        // one in front would have them land on another application. The server
        // sets `windowVerified` once Accessibility has confirmed this tab's
        // window is the one in front, which is all a click needs: with the
        // address bar holding the keyboard the page has no focus, and clicking
        // into it is how a person gives it focus.
        if (params.windowVerified !== true) assertPageFocused("native mouse events");
        /**
         * @param {number} cssX
         * @param {number} cssY
         * @returns {ScreenPoint}
         */
        const toScreen = (cssX, cssY) => ({
            x: window.screenX + (window.outerWidth - window.innerWidth) + cssX,
            y: window.screenY + (window.outerHeight - window.innerHeight) + cssY,
            pageX: cssX + window.scrollX,
            pageY: cssY + window.scrollY,
            // The viewport point itself, which is what tabdeputy's trusted input
            // (CDP Input.dispatchMouseEvent) aims at.
            viewportX: cssX,
            viewportY: cssY,
            // The point in physical screen pixels, for Firefox's trusted input
            // through the operating system. Firefox says exactly where the
            // viewport sits on screen, in CSS pixels at the page's zoom, which
            // `devicePixelRatio` (display scale times zoom) turns into device
            // pixels. The server checks where the pointer really landed.
            ...(typeof window.mozInnerScreenX === "number" ? {
                deviceX: (window.mozInnerScreenX + cssX) * window.devicePixelRatio,
                deviceY: (/** @type {number} */ (window.mozInnerScreenY) + cssY) * window.devicePixelRatio,
            } : {}),
        });
        const checked = (/** @type {{ x: number, y: number }} */ css) => {
            if (!Number.isFinite(css.x) || !Number.isFinite(css.y)
                || css.x < 0 || css.x >= window.innerWidth
                || css.y < 0 || css.y >= window.innerHeight) {
                throw toolError(
                    "invalid_input",
                    `Point (${Math.round(css.x)}, ${Math.round(css.y)}) is outside the viewport; native events at screen coordinates could hit another application`,
                    false,
                    "fix_input"
                );
            }
            return toScreen(css.x, css.y);
        };
        // A real pointer lands on whatever is at the point, so an element under
        // a modal or a banner is refused here, before the server is told where
        // to click, with the error the synthetic path gives. `force` waives the
        // cover, as it does there; an element with no area in the viewport has
        // no point to aim at, so that is refused either way. Reach is judged
        // before the viewport bounds: an element left outside the viewport is
        // the page's doing, not bad input, and a visible point is always inside.
        const aimedAt = (/** @type {Element} */ element) => {
            const point = /** @type {AimPoint} */ (aimPoint(element));
            if (!params.force || !point.visible) assertReachable(element, point);
            return checked(point);
        };

        // x/y wins over uid/selector/text here exactly as it does for the
        // synthetic path, so native and synthetic hover land on the same point.
        const pointRequested = params.x !== undefined && params.y !== undefined;
        const fromEl = /** @type {Element | null} */ (params.fromUid || params.fromSelector
            ? resolveElement({ uid: params.fromUid, selector: params.fromSelector })
            : (!pointRequested && (params.uid || params.selector || params.text))
                ? resolveElement(params)
                : null);
        const toEl = /** @type {Element | null} */ (params.toUid || params.toSelector
            ? resolveElement({ uid: params.toUid, selector: params.toSelector })
            : null);

        // Scroll only when an endpoint is off-viewport, before any
        // measurement: scrolling shifts every rect, so measuring between two
        // scrolls returns a stale point. A drag whose endpoints cannot share
        // one scroll position is refused as out of reach instead of dragging
        // whatever happens to sit at the stale point.
        const ensureVisible = (/** @type {Element} */ element) => {
            const r = element.getBoundingClientRect();
            const visible = r.top >= 0 && r.bottom <= window.innerHeight
                && r.left >= 0 && r.right <= window.innerWidth;
            if (!visible) element.scrollIntoView({ behavior: "instant", block: "center" });
        };
        if (fromEl) ensureVisible(fromEl);
        if (toEl) ensureVisible(toEl);

        let from;
        if (fromEl) {
            from = aimedAt(fromEl);
        } else if (pointRequested) {
            from = checked({ x: Number(params.x), y: Number(params.y) });
        } else {
            throw toolError(
                "invalid_input",
                "native pointer requires uid, selector, text, or x/y",
                false,
                "fix_input"
            );
        }

        const to = toEl ? aimedAt(toEl) : undefined;
        /** @type {{ from: ScreenPoint, to?: ScreenPoint, pageWidth?: number }} */
        const points = to ? { from, to } : { from };
        // The whole page's width, which the web area Accessibility shows
        // covers too, so the server can tell the zoom from the two.
        const scroller = document.scrollingElement;
        if (scroller) points.pageWidth = scroller.scrollWidth;
        return points;
    }

    // A native key reaches whatever Safari has focused; when the chrome (e.g.
    // the address bar) holds focus the page never sees it. Pull focus into
    // the document unless the page already has it, and say so if that did
    // not work rather than reporting a page ready that is not. The body is only
    // made focusable for the moment it takes, and put back as the page had it:
    // a body that stays focusable changes how the page tabs and clicks.
    function prepareNativeKey() {
        const body = document.body;
        const pulling = !document.hasFocus() && body;
        const previous = pulling ? body.getAttribute("tabindex") : null;
        if (pulling) {
            body.setAttribute("tabindex", "-1");
            body.focus({ preventScroll: true });
        }
        try {
            assertPageFocused("native key events");
        } finally {
            if (pulling) {
                if (previous === null) body.removeAttribute("tabindex");
                else body.setAttribute("tabindex", previous);
            }
        }
        return "Page ready for native key";
    }


    // Where the real pointer last moved over this page, by the page's own
    // trusted events. Firefox's trusted input moves the pointer, asks this,
    // and stops if it landed anywhere but where the page said to aim, which is
    // what a wrong display scale or window position would show.
    /** @type {{ x: number, y: number, at: number } | null} */
    let lastRealPointer = null;
    // Checked because the Node tests run this file against a bare stand-in
    // document; every real one has it.
    if (typeof document.addEventListener === "function") {
        document.addEventListener("mousemove", (event) => {
            if (event.isTrusted) lastRealPointer = { x: event.clientX, y: event.clientY, at: Date.now() };
        }, true);
    }
    function nativePointerCheck() {
        return lastRealPointer;
    }

    // How many real keydowns this document has seen. Before typing, Firefox's
    // trusted input taps Shift until this rises: right after a load Firefox
    // drops the first real keys, and its address bar or a panel can hold the
    // keyboard. On the window, so the page's own listeners can't hide them.
    let realKeyCount = 0;
    if (typeof window.addEventListener === "function") {
        window.addEventListener("keydown", (event) => {
            if (event.isTrusted) realKeyCount++;
        }, true);
    }
    const FRAME_TAGS = new Set(["IFRAME", "FRAME", "OBJECT", "EMBED"]);
    // A frame's keys don't pass through this document, so there it can't tell.
    function nativeKeyCheck() {
        const active = document.activeElement;
        return { count: realKeyCount, inFrame: Boolean(active && FRAME_TAGS.has(active.tagName)) };
    }

    Object.assign(mcp, { dragElement, hoverElement, nativeKeyCheck, nativePointerCheck, nativePointerPoints, prepareNativeKey, pressKey, scrollPage });
})();
