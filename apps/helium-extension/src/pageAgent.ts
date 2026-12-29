interface AmblyPageAgent {
  dispatch(action: string, params?: Record<string, unknown>): Promise<unknown> | unknown;
}

interface AmblyPageAgentGlobal {
  __amblyPageAgent?: AmblyPageAgent;
  window?: AmblyPageAgentGlobal;
}

(() => {
  const globalTarget = globalThis as unknown as AmblyPageAgentGlobal;
  if (globalTarget.__amblyPageAgent) return;

  interface RectBox {
    readonly x: number;
    readonly y: number;
    readonly width: number;
    readonly height: number;
  }

  interface VisibilityInfo {
    readonly hidden: boolean;
    readonly skipSubtree: boolean;
    readonly skipSelf: boolean;
    readonly rect: RectBox | null;
    readonly style: CSSStyleDeclaration | null;
  }

  interface RefEntry {
    readonly ref: WeakRef<Element>;
    readonly role: string;
    readonly name: string;
    readonly tag: string;
    readonly selectorHint: string;
    readonly framePrefix: string;
  }

  interface SnapshotNode {
    readonly ref: string;
    readonly role: string;
    readonly name: string;
    readonly tag: string;
    readonly rect: RectBox;
  }

  interface FindMatch {
    readonly ref: string;
    readonly role: string;
    readonly name: string;
    readonly tag: string;
    readonly text: string;
    readonly rect: RectBox;
    readonly state: Record<string, boolean>;
  }

  type LabelIndexCache = WeakMap<Document | ShadowRoot, Map<string, string>>;

  const OVERLAY_ATTR = "data-ambly-overlay";
  const MARKS_VALUE = "marks";
  const INDICATOR_VALUE = "indicator";
  const INDICATOR_AUTOHIDE_MS = 4_000;
  const WAIT_MUTATION_THROTTLE_MS = 80;
  const PORTAL_OPTION_WAIT_MS = 400;

  const SKIP_TAGS = new Set([
    "SCRIPT",
    "STYLE",
    "NOSCRIPT",
    "TEMPLATE",
    "META",
    "LINK",
    "HEAD",
    "TITLE",
    "BASE",
    "PATH",
    "G",
    "CIRCLE",
    "RECT",
    "POLYGON",
    "POLYLINE",
    "LINE",
    "ELLIPSE",
    "DEFS",
    "CLIPPATH",
    "LINEARGRADIENT",
    "RADIALGRADIENT",
    "STOP",
    "MASK",
    "SYMBOL",
    "USE",
    "FILTER",
    "FEGAUSSIANBLUR",
    "PATTERN",
    "MARKER",
  ]);

  const INTERACTIVE_ROLES = new Set([
    "button",
    "link",
    "textbox",
    "searchbox",
    "combobox",
    "listbox",
    "option",
    "checkbox",
    "radio",
    "switch",
    "slider",
    "spinbutton",
    "tab",
    "menuitem",
    "menuitemcheckbox",
    "menuitemradio",
    "treeitem",
  ]);

  const LANDMARK_ROLES = new Set([
    "heading",
    "img",
    "dialog",
    "alertdialog",
    "alert",
    "status",
    "navigation",
    "main",
    "form",
    "region",
    "search",
    "banner",
    "contentinfo",
    "complementary",
    "article",
    "table",
    "row",
    "columnheader",
    "rowheader",
    "cell",
    "list",
    "listitem",
    "tabpanel",
    "tablist",
    "menu",
    "menubar",
    "toolbar",
    "tree",
    "progressbar",
    "meter",
    "iframe",
  ]);

  const TEXT_NAME_ROLES = new Set([
    "button",
    "link",
    "heading",
    "tab",
    "menuitem",
    "menuitemcheckbox",
    "menuitemradio",
    "option",
    "checkbox",
    "radio",
    "switch",
    "treeitem",
    "columnheader",
    "rowheader",
    "cell",
  ]);

  const CONTAINER_TEXT_ROLES = new Set(["cell", "columnheader", "rowheader", "heading"]);

  const FORM_CONTROL_TAGS = new Set(["INPUT", "TEXTAREA", "SELECT", "METER", "PROGRESS"]);
  const BLOCK_TAGS = new Set([
    "P",
    "DIV",
    "SECTION",
    "ARTICLE",
    "MAIN",
    "HEADER",
    "FOOTER",
    "ASIDE",
    "NAV",
    "BLOCKQUOTE",
    "PRE",
    "TR",
    "TABLE",
    "UL",
    "OL",
    "DL",
    "DT",
    "DD",
    "FIGURE",
    "FIGCAPTION",
    "ADDRESS",
    "FORM",
    "FIELDSET",
    "HR",
  ]);

  const MASKED_TEXT_SECURITY = new Set(["disc", "circle", "square"]);

  const SENSITIVE_URL_PARAM_RE =
    /(?:token|code|api[-_]?key|apikey|key|secret|sig|signature|auth|password|passwd|pwd|session|credential|x-amz-[a-z0-9_-]*|jwt|csrf|xsrf|bearer)/i;

  const RICH_EDITOR_SELECTOR =
    ".cm-editor, .CodeMirror, .monaco-editor, .ProseMirror, [data-lexical-editor]";

  const refMap = new Map<string, RefEntry>();
  const elToRef = new WeakMap<Element, string>();
  const refCounters = new Map<string, number>();
  const docToFramePrefix = new WeakMap<Document, string>();
  let nextFrameIndex = 1;
  let nextPruneAt = 4000;

  let indicatorState: { host: HTMLDivElement; labelEl: HTMLSpanElement } | null = null;
  let indicatorAutoHideTimer: ReturnType<typeof setTimeout> | undefined;

  const nowMs = (): number =>
    typeof performance !== "undefined" && typeof performance.now === "function"
      ? performance.now()
      : Date.now();

  const cssEscape = (value: string): string => {
    if (typeof CSS !== "undefined" && typeof CSS.escape === "function") {
      return CSS.escape(value);
    }
    return value.replace(/[^a-zA-Z0-9_-]/g, "\\$&");
  };

  const cleanWhitespace = (text: string): string => text.replace(/\s+/g, " ").trim();

  const truncateText = (text: string, max: number): string =>
    text.length <= max ? text : `${text.slice(0, Math.max(0, max - 1))}…`;

  const escapeQuotes = (text: string): string =>
    text.replace(/\\/g, "\\\\").replace(/"/g, '\\"').replace(/\r?\n/g, " ");

  const decodeQueryKey = (rawKey: string): string => {
    try {
      return decodeURIComponent(rawKey.replace(/\+/g, " "));
    } catch {
      return rawKey;
    }
  };

  const redactQueryString = (
    raw: string,
  ): { readonly value: string; readonly changed: boolean } => {
    let changed = false;
    const parts = raw.split("&").map((part) => {
      const eq = part.indexOf("=");
      if (eq === -1) return part;
      const rawKey = part.slice(0, eq);
      if (!SENSITIVE_URL_PARAM_RE.test(decodeQueryKey(rawKey))) return part;
      changed = true;
      return `${rawKey}=[redacted]`;
    });
    return { value: changed ? parts.join("&") : raw, changed };
  };

  const redactUrl = (rawUrl: string, baseUrl?: string): string => {
    let parsed: URL;
    try {
      parsed = baseUrl !== undefined ? new URL(rawUrl, baseUrl) : new URL(rawUrl);
    } catch {
      return rawUrl.slice(0, 500);
    }

    if (parsed.username.length > 0 || parsed.password.length > 0) {
      parsed.username = "";
      parsed.password = "";
    }

    if (parsed.search.length > 1) {
      const redacted = redactQueryString(parsed.search.slice(1));
      if (redacted.changed) {
        parsed.search = `?${redacted.value}`;
      }
    }

    if (parsed.hash.length > 1) {
      const hashBody = parsed.hash.slice(1);
      const qIndex = hashBody.indexOf("?");
      const eqIndex = hashBody.indexOf("=");
      if (qIndex !== -1 && (eqIndex === -1 || qIndex < eqIndex)) {
        const redacted = redactQueryString(hashBody.slice(qIndex + 1));
        if (redacted.changed) {
          parsed.hash = `#${hashBody.slice(0, qIndex + 1)}${redacted.value}`;
        }
      } else if (eqIndex !== -1) {
        const redacted = redactQueryString(hashBody);
        if (redacted.changed) {
          parsed.hash = `#${redacted.value}`;
        }
      }
    }

    return parsed.toString();
  };

  // SVG elements in HTML documents expose lowercase/camelCase tagNames (e.g. "path", "clipPath").
  const isSkippedTag = (tag: string): boolean =>
    SKIP_TAGS.has(tag) || (tag.charCodeAt(0) >= 97 && SKIP_TAGS.has(tag.toUpperCase()));

  const isDocumentNode = (node: Node | null): node is Document =>
    node !== null && node.nodeType === 9;
  const isShadowRootNode = (node: Node | null): node is ShadowRoot =>
    node !== null && node.nodeType === 11 && "host" in node;

  const isOverlayHost = (el: Element): boolean => el.hasAttribute(OVERLAY_ATTR);

  const isInputEl = (el: Element): el is HTMLInputElement => el.tagName === "INPUT";
  const isTextAreaEl = (el: Element): el is HTMLTextAreaElement => el.tagName === "TEXTAREA";
  const isSelectEl = (el: Element): el is HTMLSelectElement => el.tagName === "SELECT";
  const isIframeEl = (el: Element): el is HTMLIFrameElement => el.tagName === "IFRAME";

  const getInputType = (el: HTMLInputElement): string =>
    (el.getAttribute("type") ?? el.type ?? "text").toLowerCase();

  const getComputedStyleSafe = (el: Element): CSSStyleDeclaration | null => {
    const view = el.ownerDocument?.defaultView ?? globalThis;
    if (typeof view.getComputedStyle !== "function") return null;
    try {
      return view.getComputedStyle(el);
    } catch {
      return null;
    }
  };

  const isPasswordInput = (el: Element, cachedStyle?: CSSStyleDeclaration | null): boolean => {
    if (isInputEl(el) && getInputType(el) === "password") return true;
    const style = cachedStyle !== undefined ? cachedStyle : getComputedStyleSafe(el);
    if (!style) return false;
    const raw =
      typeof style.getPropertyValue === "function"
        ? style.getPropertyValue("-webkit-text-security")
        : "";
    const fallback = Reflect.get(style, "webkitTextSecurity");
    const value = (raw || (typeof fallback === "string" ? fallback : "")).trim().toLowerCase();
    return MASKED_TEXT_SECURITY.has(value);
  };

  const getRectSafe = (el: Element): RectBox => {
    try {
      const r = el.getBoundingClientRect();
      return { x: r.left, y: r.top, width: r.width, height: r.height };
    } catch {
      return { x: 0, y: 0, width: 0, height: 0 };
    }
  };

  const getViewportRect = (el: Element): RectBox => {
    let { x, y, width, height } = getRectSafe(el);
    let doc: Document | null = el.ownerDocument;
    while (doc) {
      let frame: Element | null = null;
      try {
        frame = doc.defaultView?.frameElement ?? null;
      } catch {
        break;
      }
      if (!frame) break;
      const frameRect = getRectSafe(frame);
      x += frameRect.x;
      y += frameRect.y;
      doc = frame.ownerDocument;
    }
    return { x, y, width, height };
  };

  const getIframeContentDoc = (
    iframe: HTMLIFrameElement,
  ): { doc: Document | null; crossOrigin: boolean } => {
    try {
      const doc = iframe.contentDocument;
      if (doc) return { doc, crossOrigin: false };
      const src = (iframe.getAttribute("src") ?? "").trim();
      const crossOrigin =
        src.length > 0 && !src.startsWith("about:") && !src.startsWith("javascript:");
      return { doc: null, crossOrigin };
    } catch {
      return { doc: null, crossOrigin: true };
    }
  };

  const getFramePrefixForDoc = (doc: Document): string => {
    if (doc === document) return "";
    const existing = docToFramePrefix.get(doc);
    if (existing !== undefined) return existing;
    const prefix = `f${nextFrameIndex++}`;
    docToFramePrefix.set(doc, prefix);
    return prefix;
  };

  const isZeroCssSize = (value: string | undefined): boolean => value === "0px" || value === "0";

  const getVisibility = (el: Element, needRect = false): VisibilityInfo => {
    if (isSkippedTag(el.tagName) || isOverlayHost(el)) {
      return { hidden: true, skipSubtree: true, skipSelf: true, rect: null, style: null };
    }
    if (el.hasAttribute("hidden") || el.getAttribute("aria-hidden") === "true") {
      return { hidden: true, skipSubtree: true, skipSelf: true, rect: null, style: null };
    }
    if (isInputEl(el) && getInputType(el) === "hidden") {
      return { hidden: true, skipSubtree: true, skipSelf: true, rect: null, style: null };
    }

    const style = getComputedStyleSafe(el);
    if (style) {
      if (style.display === "none") {
        return { hidden: true, skipSubtree: true, skipSelf: true, rect: null, style };
      }
      if (style.visibility === "hidden" || style.visibility === "collapse") {
        return { hidden: true, skipSubtree: false, skipSelf: true, rect: null, style };
      }
      if (style.display !== "contents") {
        const clipped =
          style.overflow === "hidden" ||
          style.overflow === "clip" ||
          style.overflowX === "hidden" ||
          style.overflowY === "hidden";
        const zeroClipHint =
          clipped &&
          (isZeroCssSize(style.width) ||
            isZeroCssSize(style.height) ||
            isZeroCssSize(style.maxWidth) ||
            isZeroCssSize(style.maxHeight));
        if (needRect || zeroClipHint) {
          const rect = getRectSafe(el);
          if (rect.width <= 0 && rect.height <= 0) {
            const isLeaf = el.childElementCount === 0 && !el.shadowRoot;
            if (clipped || isLeaf) {
              return { hidden: true, skipSubtree: true, skipSelf: true, rect, style };
            }
            return { hidden: true, skipSubtree: false, skipSelf: true, rect, style };
          }
          return { hidden: false, skipSubtree: false, skipSelf: false, rect, style };
        }
      }
      return {
        hidden: false,
        skipSubtree: false,
        skipSelf: false,
        rect: needRect ? getRectSafe(el) : null,
        style,
      };
    }

    return {
      hidden: false,
      skipSubtree: false,
      skipSelf: false,
      rect: needRect ? getRectSafe(el) : null,
      style: null,
    };
  };

  const isElementHidden = (el: Element): boolean => {
    let current: Element | null = el;
    while (current) {
      const vis = getVisibility(current, current === el);
      if (current === el && vis.hidden) return true;
      if (current !== el && vis.skipSubtree) return true;
      if (current.parentElement) {
        current = current.parentElement;
      } else {
        const root = current.getRootNode();
        current = isShadowRootNode(root) ? root.host : null;
      }
    }
    return false;
  };

  const matchesRichEditor = (el: Element): boolean => {
    try {
      return el.matches(RICH_EDITOR_SELECTOR);
    } catch {
      return false;
    }
  };

  const isContentEditableSelf = (el: Element): boolean => {
    const htmlEl = el as HTMLElement;
    if (htmlEl.isContentEditable === true) return true;
    const attr = el.getAttribute("contenteditable");
    return attr !== null && attr.toLowerCase() !== "false";
  };

  const isRichTextOrContentEditable = (el: Element, insideRichEditor?: boolean): boolean => {
    if (insideRichEditor === true) return true;
    if (isContentEditableSelf(el)) return true;
    if (insideRichEditor === false) return false;
    try {
      return Boolean(el.closest(RICH_EDITOR_SELECTOR));
    } catch {
      return false;
    }
  };

  const computeRole = (el: Element, insideRichEditor?: boolean): string => {
    const explicit = el.getAttribute("role")?.trim().toLowerCase().split(/\s+/)[0];
    if (explicit && explicit !== "none" && explicit !== "presentation") {
      return explicit;
    }

    const tag = el.tagName;
    if (tag === "A") return el.hasAttribute("href") ? "link" : "";
    if (tag === "BUTTON" || tag === "SUMMARY") return "button";
    if (tag === "TEXTAREA") return "textbox";
    if (tag === "OPTION") return "option";
    if (tag === "DIALOG") return "dialog";
    if (tag === "NAV") return "navigation";
    if (tag === "MAIN") return "main";
    if (tag === "FORM") return "form";
    if (tag === "ASIDE") return "complementary";
    if (tag === "ARTICLE") return "article";
    if (tag === "SEARCH") return "search";
    if (tag === "TABLE") return "table";
    if (tag === "TR") return "row";
    if (tag === "TH") return "columnheader";
    if (tag === "TD") return "cell";
    if (tag === "UL" || tag === "OL") return "list";
    if (tag === "LI") return "listitem";
    if (tag === "PROGRESS") return "progressbar";
    if (tag === "METER") return "meter";
    if (tag === "IFRAME") return "iframe";
    if (/^H[1-6]$/.test(tag)) return "heading";
    if (tag === "IMG") return el.getAttribute("alt") === "" ? "" : "img";

    if (tag === "SELECT") {
      const size = Number(el.getAttribute("size") ?? "0");
      return el.hasAttribute("multiple") || size > 1 ? "listbox" : "combobox";
    }

    if (isInputEl(el)) {
      const type = getInputType(el);
      if (type === "hidden") return "";
      if (type === "button" || type === "submit" || type === "reset" || type === "image") {
        return "button";
      }
      if (type === "checkbox") return "checkbox";
      if (type === "radio") return "radio";
      if (type === "range") return "slider";
      if (type === "search") return "searchbox";
      if (type === "number") return "spinbutton";
      return el.hasAttribute("list") ? "combobox" : "textbox";
    }

    if (tag === "SECTION") {
      if (el.hasAttribute("aria-label") || el.hasAttribute("aria-labelledby")) return "region";
      return "";
    }

    if (isRichTextOrContentEditable(el, insideRichEditor)) return "textbox";
    if (el.hasAttribute("onclick")) return "button";

    return "";
  };

  const isFocusableNonSemantic = (el: Element): boolean => {
    const tabIndexAttr = el.getAttribute("tabindex");
    if (tabIndexAttr === null) return false;
    const parsed = Number.parseInt(tabIndexAttr, 10);
    return !Number.isNaN(parsed) && parsed >= 0;
  };

  const isInteractiveElement = (el: Element, role: string, insideRichEditor?: boolean): boolean => {
    if (INTERACTIVE_ROLES.has(role)) return true;
    if (isRichTextOrContentEditable(el, insideRichEditor)) return true;
    if (el.hasAttribute("onclick")) return true;
    return isFocusableNonSemantic(el) && !LANDMARK_ROLES.has(role);
  };

  const collectVisibleText = (node: Node, maxChars = 200): string => {
    const parts: string[] = [];
    const visitedDocs = new Set<Document>();
    if (node.ownerDocument) visitedDocs.add(node.ownerDocument);
    let len = 0;

    const visit = (current: Node): void => {
      if (len >= maxChars) return;
      if (current.nodeType === 3) {
        const text = cleanWhitespace(current.nodeValue ?? "");
        if (text) {
          parts.push(text);
          len += text.length + 1;
        }
        return;
      }
      if (current.nodeType !== 1) return;
      const el = current as Element;
      const isLeaf = el.childElementCount === 0 && !el.shadowRoot;
      const vis = getVisibility(el, isLeaf);
      if (vis.skipSubtree) return;
      if (isPasswordInput(el, vis.style)) return;
      if (!vis.skipSelf && el.tagName === "IMG") {
        const alt = cleanWhitespace(el.getAttribute("alt") ?? "");
        if (alt) {
          parts.push(alt);
          len += alt.length + 1;
        }
        return;
      }
      if (isIframeEl(el)) {
        const { doc } = getIframeContentDoc(el);
        if (doc && !visitedDocs.has(doc)) {
          visitedDocs.add(doc);
          const body = doc.body ?? doc.documentElement;
          if (body) visit(body);
        }
        return;
      }
      if (el.shadowRoot) {
        for (let child = el.shadowRoot.firstChild; child; child = child.nextSibling) {
          visit(child);
          if (len >= maxChars) return;
        }
      }
      for (let child = el.firstChild; child; child = child.nextSibling) {
        visit(child);
        if (len >= maxChars) return;
      }
    };

    visit(node);
    return cleanWhitespace(parts.join(" "));
  };

  const getLabelIndexForRoot = (
    root: Document | ShadowRoot,
    cache: LabelIndexCache,
  ): Map<string, string> => {
    const existing = cache.get(root);
    if (existing) return existing;
    const index = new Map<string, string>();
    try {
      const labels = root.querySelectorAll("label[for]");
      for (let i = 0; i < labels.length; i++) {
        const label = labels[i];
        if (!label) continue;
        const forId = label.getAttribute("for");
        if (!forId) continue;
        const text = collectVisibleText(label, 120);
        if (!text) continue;
        const prev = index.get(forId);
        index.set(forId, prev ? `${prev} ${text}` : text);
      }
    } catch {
      // Ignore selector errors on non-standard roots.
    }
    cache.set(root, index);
    return index;
  };

  const getLabelTextForControl = (el: Element, labelCache?: LabelIndexCache): string => {
    const root = el.getRootNode();
    if (el.id && (isDocumentNode(root) || isShadowRootNode(root))) {
      if (labelCache) {
        const indexed = getLabelIndexForRoot(root, labelCache).get(el.id);
        if (indexed) return indexed;
      } else {
        try {
          const labels = root.querySelectorAll(`label[for="${cssEscape(el.id)}"]`);
          if (labels.length > 0) {
            const parts: string[] = [];
            for (let i = 0; i < labels.length; i++) {
              const label = labels[i];
              if (!label) continue;
              const text = collectVisibleText(label, 120);
              if (text) parts.push(text);
            }
            const joined = parts.join(" ");
            if (joined) return joined;
          }
        } catch {
          // Invalid selector fallback ignored.
        }
      }
    }
    try {
      const wrappingLabel = el.closest("label");
      if (wrappingLabel) {
        const parts: string[] = [];
        for (let child = wrappingLabel.firstChild; child; child = child.nextSibling) {
          if (child === el) continue;
          if (child.nodeType === 1 && (child as Element).contains(el)) continue;
          const text = collectVisibleText(child, 120);
          if (text) parts.push(text);
        }
        const combined = cleanWhitespace(parts.join(" "));
        if (combined) return combined;
      }
    } catch {
      // closest unavailable fallback ignored.
    }
    return "";
  };

  const computeExplicitAccessibleName = (el: Element): string => {
    const root = el.getRootNode();
    const labelledBy = el.getAttribute("aria-labelledby")?.trim();
    if (labelledBy && (isDocumentNode(root) || isShadowRootNode(root))) {
      const pieces: string[] = [];
      for (const id of labelledBy.split(/\s+/)) {
        if (!id) continue;
        const target = isDocumentNode(root)
          ? root.getElementById(id)
          : root.querySelector(`#${cssEscape(id)}`);
        if (target) {
          const text = collectVisibleText(target, 120);
          if (text) pieces.push(text);
        }
      }
      const joined = cleanWhitespace(pieces.join(" "));
      if (joined) return truncateText(joined, 120);
    }

    const ariaLabel = cleanWhitespace(el.getAttribute("aria-label") ?? "");
    if (ariaLabel) return truncateText(ariaLabel, 120);

    const title = cleanWhitespace(el.getAttribute("title") ?? "");
    if (title) return truncateText(title, 120);

    return "";
  };

  const computeAccessibleName = (
    el: Element,
    role?: string,
    labelCache?: LabelIndexCache,
  ): string => {
    const effectiveRole = role ?? computeRole(el);
    const root = el.getRootNode();

    const labelledBy = el.getAttribute("aria-labelledby")?.trim();
    if (labelledBy && (isDocumentNode(root) || isShadowRootNode(root))) {
      const pieces: string[] = [];
      for (const id of labelledBy.split(/\s+/)) {
        if (!id) continue;
        const target = isDocumentNode(root)
          ? root.getElementById(id)
          : root.querySelector(`#${cssEscape(id)}`);
        if (target) {
          const text = collectVisibleText(target, 120);
          if (text) pieces.push(text);
        }
      }
      const joined = cleanWhitespace(pieces.join(" "));
      if (joined) return truncateText(joined, 120);
    }

    const ariaLabel = cleanWhitespace(el.getAttribute("aria-label") ?? "");
    if (ariaLabel) return truncateText(ariaLabel, 120);

    if (FORM_CONTROL_TAGS.has(el.tagName) || INTERACTIVE_ROLES.has(effectiveRole)) {
      const labelText = getLabelTextForControl(el, labelCache);
      if (labelText) return truncateText(labelText, 120);
    }

    const alt = cleanWhitespace(el.getAttribute("alt") ?? "");
    if (alt) return truncateText(alt, 120);

    const placeholder = cleanWhitespace(el.getAttribute("placeholder") ?? "");
    if (placeholder) return truncateText(placeholder, 120);

    const title = cleanWhitespace(el.getAttribute("title") ?? "");
    if (title) return truncateText(title, 120);

    if (isInputEl(el)) {
      const type = getInputType(el);
      if (type === "button" || type === "submit" || type === "reset") {
        const btnVal = cleanWhitespace(el.value ?? "");
        if (btnVal) return truncateText(btnVal, 120);
      }
    }

    if (
      TEXT_NAME_ROLES.has(effectiveRole) ||
      effectiveRole === "dialog" ||
      effectiveRole === "alert"
    ) {
      if (effectiveRole !== "dialog" && effectiveRole !== "alert") {
        const text = collectVisibleText(el, 120);
        if (text) return truncateText(text, 120);
      }
    }

    return "";
  };

  const hasInteractiveDescendant = (root: Element, insideRichEditor: boolean): boolean => {
    let steps = 0;
    const visit = (parent: Element, inRich: boolean): boolean => {
      for (let child = parent.firstElementChild; child; child = child.nextElementSibling) {
        if (++steps > 48) return false;
        const vis = getVisibility(child, false);
        if (vis.skipSubtree) continue;
        const nextInRich = inRich || matchesRichEditor(child);
        if (!vis.skipSelf) {
          const role = computeRole(child, nextInRich);
          if (isInteractiveElement(child, role, nextInRich)) return true;
        }
        if (visit(child, nextInRich)) return true;
      }
      return false;
    };
    return visit(root, insideRichEditor);
  };

  const buildSelectorHint = (el: Element): string => {
    const tag = el.tagName.toLowerCase();
    if (el.id) return `#${cssEscape(el.id)}`;

    for (const attr of ["data-testid", "data-test", "data-cy"]) {
      const val = el.getAttribute(attr);
      if (val) return `[${attr}="${escapeQuotes(val)}"]`;
    }

    const nameAttr = el.getAttribute("name");
    if (nameAttr && FORM_CONTROL_TAGS.has(el.tagName)) {
      return `${tag}[name="${escapeQuotes(nameAttr)}"]`;
    }

    const ariaLabel = el.getAttribute("aria-label");
    if (ariaLabel) return `${tag}[aria-label="${escapeQuotes(ariaLabel)}"]`;

    const placeholder = el.getAttribute("placeholder");
    if (placeholder) return `${tag}[placeholder="${escapeQuotes(placeholder)}"]`;

    const segments: string[] = [];
    let current: Element | null = el;
    for (let depth = 0; current && depth < 3; depth++) {
      const segTag = current.tagName.toLowerCase();
      if (current.id) {
        segments.unshift(`#${cssEscape(current.id)}`);
        break;
      }
      const parent: Element | null = current.parentElement;
      if (!parent) {
        segments.unshift(segTag);
        break;
      }
      let index = 1;
      let sibling = current.previousElementSibling;
      let steps = 0;
      while (sibling) {
        if (++steps > 256) return "";
        if (sibling.tagName === current.tagName) index++;
        sibling = sibling.previousElementSibling;
      }
      segments.unshift(`${segTag}:nth-of-type(${index})`);
      current = parent;
    }
    return segments.join(" > ");
  };

  const isConnectedToCurrentPage = (el: Element): boolean => {
    if (!el.isConnected) return false;
    let doc: Document | null = el.ownerDocument;
    while (doc && doc !== document) {
      let frame: Element | null = null;
      try {
        frame = doc.defaultView?.frameElement ?? null;
      } catch {
        return false;
      }
      if (!frame || !frame.isConnected) return false;
      doc = frame.ownerDocument;
    }
    return doc === document;
  };

  const pruneDeadRefs = (): void => {
    if (refMap.size <= nextPruneAt) return;
    for (const [id, entry] of refMap.entries()) {
      const el = entry.ref.deref();
      if (!el || !isConnectedToCurrentPage(el)) refMap.delete(id);
    }
    nextPruneAt = Math.max(4000, refMap.size * 2);
  };

  const assignRef = (el: Element, role: string, name: string, framePrefix: string): string => {
    const existing = elToRef.get(el);
    if (existing && existing.startsWith(`${framePrefix}e`)) {
      refMap.set(existing, {
        ref: new WeakRef(el),
        role,
        name,
        tag: el.tagName.toLowerCase(),
        selectorHint: buildSelectorHint(el),
        framePrefix,
      });
      return existing;
    }

    pruneDeadRefs();
    const next = (refCounters.get(framePrefix) ?? 0) + 1;
    refCounters.set(framePrefix, next);
    const id = `${framePrefix}e${next}`;
    elToRef.set(el, id);
    refMap.set(id, {
      ref: new WeakRef(el),
      role,
      name,
      tag: el.tagName.toLowerCase(),
      selectorHint: buildSelectorHint(el),
      framePrefix,
    });
    return id;
  };

  const querySelectorDeep = (
    root: Document | ShadowRoot | Element,
    selector: string,
  ): Element | null => {
    try {
      const direct = root.querySelector(selector);
      if (direct && !isOverlayHost(direct)) return direct;
    } catch {
      throw new Error(`Invalid CSS selector: "${selector}"`);
    }

    const walk = (container: Document | ShadowRoot | Element): Element | null => {
      let child: Element | null = isDocumentNode(container)
        ? container.documentElement
        : container.firstElementChild;

      while (child) {
        if (!isOverlayHost(child)) {
          if (child.shadowRoot) {
            const inShadow = child.shadowRoot.querySelector(selector);
            if (inShadow && !isOverlayHost(inShadow)) return inShadow;
            const deeperShadow = walk(child.shadowRoot);
            if (deeperShadow) return deeperShadow;
          }
          if (isIframeEl(child)) {
            const { doc } = getIframeContentDoc(child);
            if (doc) {
              const inFrame = querySelectorDeep(doc, selector);
              if (inFrame) return inFrame;
            }
          }
          const nested = walk(child);
          if (nested) return nested;
        }
        child = isDocumentNode(container) ? null : child.nextElementSibling;
      }
      return null;
    };

    return walk(root);
  };

  const findDocByFramePrefix = (framePrefix: string): Document | null => {
    if (framePrefix === "") return document;
    const visit = (root: Document | ShadowRoot | Element): Document | null => {
      let child: Element | null = isDocumentNode(root)
        ? root.documentElement
        : root.firstElementChild;
      while (child) {
        if (!isOverlayHost(child)) {
          if (child.shadowRoot) {
            const found = visit(child.shadowRoot);
            if (found) return found;
          }
          if (isIframeEl(child)) {
            const { doc } = getIframeContentDoc(child);
            if (doc) {
              if (getFramePrefixForDoc(doc) === framePrefix) return doc;
              const nested = visit(doc);
              if (nested) return nested;
            }
          }
          const deeper = visit(child);
          if (deeper) return deeper;
        }
        child = isDocumentNode(root) ? null : child.nextElementSibling;
      }
      return null;
    };
    return visit(document);
  };

  const findByRoleAndName = (
    root: Document | ShadowRoot | Element,
    targetRole: string,
    targetName: string,
    targetTag: string,
  ): Element | null => {
    const walk = (node: Document | ShadowRoot | Element, inRich: boolean): Element | null => {
      let child: Element | null = isDocumentNode(node)
        ? node.documentElement
        : node.firstElementChild;
      while (child) {
        if (!isOverlayHost(child)) {
          const vis = getVisibility(child, false);
          if (!vis.skipSubtree) {
            const nextInRich = inRich || matchesRichEditor(child);
            if (!vis.skipSelf) {
              const role = computeRole(child, nextInRich);
              if (
                role === targetRole &&
                (targetTag === "" || child.tagName.toLowerCase() === targetTag)
              ) {
                const name = computeAccessibleName(child, role);
                if (name === targetName) return child;
              }
            }
            if (child.shadowRoot) {
              const inShadow = walk(child.shadowRoot, false);
              if (inShadow) return inShadow;
            }
            const nested = walk(child, nextInRich);
            if (nested) return nested;
          }
        }
        child = isDocumentNode(node) ? null : child.nextElementSibling;
      }
      return null;
    };
    return walk(root, false);
  };

  const resolveElementByRef = (rawRef: string): Element | null => {
    const refId = rawRef.trim().replace(/^@/, "");
    const entry = refMap.get(refId);
    if (!entry) return null;

    const direct = entry.ref.deref();
    if (direct && isConnectedToCurrentPage(direct)) return direct;

    const rootDoc = findDocByFramePrefix(entry.framePrefix) ?? document;

    if (entry.selectorHint) {
      try {
        const candidate = querySelectorDeep(rootDoc, entry.selectorHint);
        if (candidate && candidate.isConnected && !isElementHidden(candidate)) {
          const candRole = computeRole(candidate);
          const candTag = candidate.tagName.toLowerCase();
          // Require matching accessible name when non-empty so SPA re-renders never mis-target a different control.
          const nameMatches =
            entry.name === "" || computeAccessibleName(candidate, candRole) === entry.name;
          if ((candRole === entry.role || candTag === entry.tag) && nameMatches) {
            elToRef.set(candidate, refId);
            refMap.set(refId, { ...entry, ref: new WeakRef(candidate) });
            return candidate;
          }
        }
      } catch {
        // Fallback hint may no longer parse cleanly.
      }
    }

    if (entry.name) {
      const recovered = findByRoleAndName(rootDoc, entry.role, entry.name, entry.tag);
      if (recovered && recovered.isConnected) {
        elToRef.set(recovered, refId);
        refMap.set(refId, { ...entry, ref: new WeakRef(recovered) });
        return recovered;
      }
    }

    return null;
  };

  const resolveTarget = (
    ref: unknown,
    selector: unknown,
  ):
    | { readonly el: Element; readonly ref?: string }
    | { readonly el: null; readonly reason: string } => {
    if (typeof ref === "string" && ref.trim().length > 0) {
      const normalized = ref.trim().replace(/^@/, "");
      const el = resolveElementByRef(normalized);
      if (!el) {
        return {
          el: null,
          reason: `Ref "${normalized}" not found or no longer attached. Take a fresh snapshot to refresh refs.`,
        };
      }
      return { el, ref: normalized };
    }
    if (typeof selector === "string" && selector.trim().length > 0) {
      const el = querySelectorDeep(document, selector);
      if (!el) {
        return { el: null, reason: `No element matched selector "${selector}".` };
      }
      const existing = elToRef.get(el);
      return existing ? { el, ref: existing } : { el };
    }
    return { el: null, reason: "Either ref or selector is required." };
  };

  const isDisabled = (el: Element): boolean =>
    Boolean((el as HTMLButtonElement).disabled) || el.getAttribute("aria-disabled") === "true";

  const isFocused = (el: Element): boolean => {
    const root = el.getRootNode();
    if (isDocumentNode(root) || isShadowRootNode(root)) {
      return root.activeElement === el;
    }
    return false;
  };

  const getElementStates = (
    el: Element,
    cachedStyle?: CSSStyleDeclaration | null,
  ): Record<string, boolean> => {
    const state: Record<string, boolean> = {};
    if (isDisabled(el)) state.disabled = true;

    const checked = (isInputEl(el) && el.checked) || el.getAttribute("aria-checked") === "true";
    if (checked) state.checked = true;

    if (el.getAttribute("aria-expanded") === "true") state.expanded = true;

    const selected =
      (el.tagName === "OPTION" && (el as HTMLOptionElement).selected) ||
      el.getAttribute("aria-selected") === "true";
    if (selected) state.selected = true;

    if (Boolean((el as HTMLInputElement).required) || el.getAttribute("aria-required") === "true") {
      state.required = true;
    }
    if (isFocused(el)) state.focused = true;
    if (Boolean((el as HTMLInputElement).readOnly) || el.getAttribute("aria-readonly") === "true") {
      state.readonly = true;
    }
    if (isPasswordInput(el, cachedStyle)) {
      state.password = true;
      const hasValue =
        isInputEl(el) || isTextAreaEl(el)
          ? el.value.length > 0
          : (el.textContent ?? "").trim().length > 0;
      if (hasValue) state.filled = true;
    }
    return state;
  };

  const formatHref = (el: Element, mode: "interactive" | "compact" | "full"): string => {
    const raw = (el.getAttribute("href") ?? "").trim();
    if (!raw) return "";
    let display: string;
    try {
      const parsed = new URL(raw, location.href);
      if (parsed.protocol === "http:" || parsed.protocol === "https:") {
        let search = "";
        if (parsed.search.length > 1 && parsed.search.length <= 24) {
          const safeParts: string[] = [];
          for (const [k, v] of parsed.searchParams.entries()) {
            safeParts.push(
              SENSITIVE_URL_PARAM_RE.test(k) ? `${k}=[redacted]` : v.length > 0 ? `${k}=${v}` : k,
            );
          }
          if (safeParts.length > 0) search = `?${safeParts.join("&")}`;
        }
        const hash =
          parsed.hash.length <= 24 && !SENSITIVE_URL_PARAM_RE.test(parsed.hash) ? parsed.hash : "";
        display =
          parsed.origin === location.origin
            ? `${parsed.pathname}${search}${hash}`
            : `${parsed.origin}${parsed.pathname}${search}${hash}`;
      } else {
        display = raw;
      }
    } catch {
      display = raw;
    }
    if (mode === "interactive" && display.length > 32) return "";
    return truncateText(display, 80);
  };

  const getElementDisplayValue = (
    el: Element,
    role: string,
    insideRichEditor?: boolean,
    cachedStyle?: CSSStyleDeclaration | null,
  ): string => {
    if (isPasswordInput(el, cachedStyle)) return "";
    if (isInputEl(el)) {
      const type = getInputType(el);
      if (
        type === "checkbox" ||
        type === "radio" ||
        type === "button" ||
        type === "submit" ||
        type === "reset" ||
        type === "image"
      ) {
        return "";
      }
      return truncateText(el.value ?? "", 120);
    }
    if (isTextAreaEl(el)) return truncateText(el.value ?? "", 120);
    if (isSelectEl(el)) {
      const selected = el.options[el.selectedIndex];
      const text = selected ? cleanWhitespace(selected.textContent ?? selected.value) : el.value;
      return truncateText(text ?? "", 120);
    }
    if (isRichTextOrContentEditable(el, insideRichEditor)) {
      return truncateText(collectVisibleText(el, 120), 120);
    }
    if (role === "slider" || role === "spinbutton" || role === "progressbar" || role === "meter") {
      const valNow = el.getAttribute("aria-valuetext") ?? el.getAttribute("aria-valuenow") ?? "";
      return truncateText(valNow, 60);
    }
    return "";
  };

  const runSnapshot = (params: Record<string, unknown> = {}) => {
    const start = nowMs();
    const rawMode = params.mode;
    const mode: "interactive" | "compact" | "full" =
      rawMode === "interactive" || rawMode === "full" ? rawMode : "compact";
    const maxChars =
      typeof params.maxChars === "number" && params.maxChars > 0
        ? Math.floor(params.maxChars)
        : 18_000;
    const includeBounds = params.includeBounds === true;
    const includeNodes = params.includeNodes === true;

    let rootEl: Element | null = document.body ?? document.documentElement;
    if (params.ref !== undefined || params.selector !== undefined) {
      const resolved = resolveTarget(params.ref, params.selector);
      if (!resolved.el) throw new Error(resolved.reason);
      rootEl = resolved.el;
    }

    const labelCache: LabelIndexCache = new WeakMap();
    const lines: string[] = [];
    const nodes: SnapshotNode[] = [];
    let charsUsed = 0;
    let totalNodes = 0;
    let interactiveCount = 0;
    let truncated = false;
    let hasClosedShadowOrCrossOriginIframe = false;
    const footerReserve = 48;

    let pendingTextParts: string[] = [];
    let pendingTextDepth = -1;
    let pendingTextLen = 0;

    const pushLine = (line: string, snapshotNode?: SnapshotNode): void => {
      if (truncated) return;
      const nextLen = charsUsed + line.length + (lines.length > 0 ? 1 : 0);
      if (nextLen > maxChars - footerReserve && lines.length > 0) {
        truncated = true;
        return;
      }
      totalNodes++;
      lines.push(line);
      charsUsed = nextLen;
      if (includeNodes && snapshotNode) nodes.push(snapshotNode);
    };

    const flushPendingText = (): void => {
      if (pendingTextParts.length === 0) return;
      const merged = cleanWhitespace(pendingTextParts.join(""));
      const depth = pendingTextDepth;
      pendingTextParts = [];
      pendingTextDepth = -1;
      pendingTextLen = 0;
      if (merged && !truncated) {
        pushLine(`${"  ".repeat(depth)}- text "${escapeQuotes(truncateText(merged, 160))}"`);
      }
    };

    const appendPendingText = (raw: string, depth: number): void => {
      if (truncated || !raw) return;
      if (pendingTextParts.length > 0 && pendingTextDepth !== depth) {
        flushPendingText();
        if (truncated) return;
      }
      if (pendingTextParts.length === 0) {
        if (!cleanWhitespace(raw)) return;
        pendingTextDepth = depth;
      }
      if (pendingTextLen >= 240) return;
      pendingTextParts.push(raw);
      pendingTextLen += raw.length;
    };

    const formatNodeLine = (
      el: Element,
      depth: number,
      role: string,
      name: string,
      ref: string | undefined,
      rect: RectBox | null,
      insideRichEditor: boolean,
      cachedStyle: CSSStyleDeclaration | null,
    ): string => {
      const indent = "  ".repeat(depth);
      const parts: string[] = [`${indent}- ${role}`];
      if (name) parts.push(`"${escapeQuotes(name)}"`);

      if (role === "heading") {
        const level =
          el.getAttribute("aria-level") ?? /^H([1-6])$/.exec(el.tagName)?.[1] ?? undefined;
        if (level) parts.push(`[level=${level}]`);
      }

      if (ref) parts.push(`[ref=${ref}]`);

      const states = getElementStates(el, cachedStyle);
      if (states.password) {
        parts.push(states.filled ? "[password, filled]" : "[password]");
      }
      if (states.disabled) parts.push("[disabled]");
      if (states.checked) parts.push("[checked]");
      if (states.expanded) parts.push("[expanded]");
      if (states.selected) parts.push("[selected]");
      if (states.required) parts.push("[required]");
      if (states.focused) parts.push("[focused]");
      if (states.readonly) parts.push("[readonly]");

      const val = getElementDisplayValue(el, role, insideRichEditor, cachedStyle);
      if (val) parts.push(`value="${escapeQuotes(val)}"`);

      if (role === "link") {
        const href = formatHref(el, mode);
        if (href) parts.push(`href="${escapeQuotes(href)}"`);
      }

      if (includeBounds && rect) {
        parts.push(
          `@(${Math.round(rect.x)},${Math.round(rect.y)},${Math.round(rect.width)},${Math.round(rect.height)})`,
        );
      }

      return parts.join(" ");
    };

    const walkChildren = (
      el: Element,
      childDepth: number,
      framePrefix: string,
      offsetX: number,
      offsetY: number,
      parentConsumedText: boolean,
      insideRichEditor: boolean,
    ): void => {
      if (truncated) return;

      if (el.shadowRoot) {
        for (let child = el.shadowRoot.firstChild; child; child = child.nextSibling) {
          walkNode(
            child,
            childDepth,
            framePrefix,
            offsetX,
            offsetY,
            parentConsumedText,
            insideRichEditor,
          );
          if (truncated) return;
        }
      }

      if (isIframeEl(el)) {
        flushPendingText();
        const { doc, crossOrigin } = getIframeContentDoc(el);
        if (crossOrigin) {
          hasClosedShadowOrCrossOriginIframe = true;
          return;
        }
        if (doc) {
          const frameRect = getRectSafe(el);
          const nextPrefix = getFramePrefixForDoc(doc);
          const body = doc.body ?? doc.documentElement;
          if (body) {
            walkChildren(
              body,
              childDepth,
              nextPrefix,
              offsetX + frameRect.x,
              offsetY + frameRect.y,
              false,
              false,
            );
            flushPendingText();
          }
        }
        return;
      }

      for (let child = el.firstChild; child; child = child.nextSibling) {
        walkNode(
          child,
          childDepth,
          framePrefix,
          offsetX,
          offsetY,
          parentConsumedText,
          insideRichEditor,
        );
        if (truncated) return;
      }
    };

    const walkNode = (
      node: Node,
      depth: number,
      framePrefix: string,
      offsetX: number,
      offsetY: number,
      parentConsumedText: boolean,
      insideRichEditor: boolean,
    ): void => {
      if (truncated) return;

      if (node.nodeType === 3) {
        if (mode === "interactive" || parentConsumedText) return;
        appendPendingText(node.nodeValue ?? "", depth);
        return;
      }
      if (node.nodeType !== 1) return;

      const el = node as Element;
      if (el.tagName === "BR") {
        flushPendingText();
        return;
      }

      const isLeaf = el.childElementCount === 0 && !el.shadowRoot;
      const vis = getVisibility(el, includeBounds || isLeaf);
      if (vis.skipSubtree) return;

      const nextInsideRichEditor = insideRichEditor || matchesRichEditor(el);
      if (vis.skipSelf) {
        walkChildren(
          el,
          depth,
          framePrefix,
          offsetX,
          offsetY,
          parentConsumedText,
          nextInsideRichEditor,
        );
        return;
      }

      const password = isPasswordInput(el, vis.style);
      const role = computeRole(el, nextInsideRichEditor);
      const interactive = isInteractiveElement(el, role, nextInsideRichEditor);
      const effectiveRole = role || (interactive ? "generic" : "");

      let rawRect = vis.rect;
      if (
        interactive &&
        rawRect === null &&
        (includeNodes || includeBounds || vis.style?.display !== "contents")
      ) {
        rawRect = getRectSafe(el);
        if (
          vis.style &&
          vis.style.display !== "contents" &&
          rawRect.width <= 0 &&
          rawRect.height <= 0
        ) {
          const clipped =
            vis.style.overflow === "hidden" ||
            vis.style.overflow === "clip" ||
            vis.style.overflowX === "hidden" ||
            vis.style.overflowY === "hidden";
          if (clipped) return;
          walkChildren(
            el,
            depth,
            framePrefix,
            offsetX,
            offsetY,
            parentConsumedText,
            nextInsideRichEditor,
          );
          return;
        }
      }

      const rect: RectBox | null =
        rawRect && (includeBounds || (interactive && includeNodes))
          ? {
              x: Math.round(rawRect.x + offsetX),
              y: Math.round(rawRect.y + offsetY),
              width: Math.round(rawRect.width),
              height: Math.round(rawRect.height),
            }
          : null;

      let emitted = false;
      let consumedText = parentConsumedText;
      const isBlock = BLOCK_TAGS.has(el.tagName);

      if (interactive) {
        flushPendingText();
        if (truncated) return;
        const name = computeAccessibleName(el, effectiveRole, labelCache);
        const ref = assignRef(el, effectiveRole, name, framePrefix);
        interactiveCount++;
        const line = formatNodeLine(
          el,
          mode === "interactive" ? 0 : depth,
          effectiveRole,
          name,
          ref,
          rect,
          nextInsideRichEditor,
          vis.style,
        );
        pushLine(
          line,
          includeNodes && rect
            ? { ref, role: effectiveRole, name, tag: el.tagName.toLowerCase(), rect }
            : undefined,
        );
        if (truncated) return;
        emitted = true;
        if (
          password ||
          TEXT_NAME_ROLES.has(effectiveRole) ||
          isInputEl(el) ||
          isTextAreaEl(el) ||
          isSelectEl(el)
        ) {
          consumedText = true;
        }
        if (password) return;
      } else if (password) {
        flushPendingText();
        return;
      } else if (mode !== "interactive") {
        const isSemantic = LANDMARK_ROLES.has(effectiveRole);
        if (isSemantic) {
          const suppressDerivedName =
            CONTAINER_TEXT_ROLES.has(effectiveRole) &&
            hasInteractiveDescendant(el, nextInsideRichEditor);
          const name = suppressDerivedName
            ? computeExplicitAccessibleName(el)
            : computeAccessibleName(el, effectiveRole, labelCache);
          const skipUnnamedWrapper = mode === "compact" && !name && effectiveRole === "list";
          if (!skipUnnamedWrapper) {
            flushPendingText();
            if (truncated) return;
            const line = formatNodeLine(
              el,
              depth,
              effectiveRole,
              name,
              undefined,
              rect,
              nextInsideRichEditor,
              vis.style,
            );
            pushLine(line);
            if (truncated) return;
            emitted = true;
            if (
              !suppressDerivedName &&
              (TEXT_NAME_ROLES.has(effectiveRole) || effectiveRole === "img")
            ) {
              consumedText = true;
            }
          }
        } else if (mode === "compact" && el.tagName === "LABEL") {
          const hasFor = Boolean(el.getAttribute("for"));
          const wrapsControl = Boolean(el.querySelector("input, textarea, select"));
          if (hasFor || wrapsControl) consumedText = true;
        } else if (mode === "full") {
          let rawDirect = "";
          for (let child = el.firstChild; child; child = child.nextSibling) {
            if (child.nodeType === 3 && child.nodeValue) {
              rawDirect += `${child.nodeValue} `;
            }
          }
          const directText = cleanWhitespace(rawDirect);
          if (directText) {
            flushPendingText();
            if (truncated) return;
            pushLine(
              `${"  ".repeat(depth)}- ${el.tagName.toLowerCase()} "${escapeQuotes(truncateText(directText, 160))}"`,
            );
            if (truncated) return;
            emitted = true;
            consumedText = true;
          }
        }
      }

      if (isBlock && !emitted) flushPendingText();
      if (truncated) return;

      const nextDepth = mode === "interactive" ? 0 : emitted ? depth + 1 : depth;
      // Avoid emitting native <option> duplicates inside collapsed <select> unless full mode.
      if (isSelectEl(el) && mode !== "full") return;
      walkChildren(
        el,
        nextDepth,
        framePrefix,
        offsetX,
        offsetY,
        consumedText,
        nextInsideRichEditor,
      );
      if (emitted || isBlock) flushPendingText();
    };

    if (rootEl) {
      if (rootEl === document.body || rootEl === document.documentElement) {
        walkChildren(rootEl, 0, getFramePrefixForDoc(rootEl.ownerDocument), 0, 0, false, false);
      } else {
        const rect = getViewportRect(rootEl);
        const raw = getRectSafe(rootEl);
        let initialInsideRich = false;
        try {
          initialInsideRich = Boolean(rootEl.closest(RICH_EDITOR_SELECTOR));
        } catch {
          initialInsideRich = false;
        }
        walkNode(
          rootEl,
          0,
          getFramePrefixForDoc(rootEl.ownerDocument),
          rect.x - raw.x,
          rect.y - raw.y,
          false,
          initialInsideRich,
        );
      }
      flushPendingText();
    }

    if (truncated) {
      lines.push(`... (truncated at ${maxChars} chars)`);
    }

    return {
      url: redactUrl(location.href),
      title: document.title,
      tree: lines.join("\n"),
      ...(includeNodes ? { nodes } : {}),
      stats: {
        totalNodes,
        interactiveCount,
        truncated,
        elapsedMs: Math.round((nowMs() - start) * 100) / 100,
      },
      hasClosedShadowOrCrossOriginIframe,
    };
  };

  const runFind = (params: Record<string, unknown> = {}) => {
    const query =
      typeof params.query === "string" ? cleanWhitespace(params.query).toLowerCase() : "";
    const roleFilter = typeof params.role === "string" ? params.role.trim().toLowerCase() : "";
    const selectorFilter = typeof params.selector === "string" ? params.selector.trim() : "";
    const limit =
      typeof params.limit === "number" && params.limit > 0
        ? Math.min(100, Math.floor(params.limit))
        : 20;

    if (selectorFilter) {
      try {
        document.documentElement?.matches(selectorFilter);
      } catch {
        throw new Error(`Invalid CSS selector: "${selectorFilter}"`);
      }
    }

    const labelCache: LabelIndexCache = new WeakMap();
    const scored: Array<{
      readonly score: number;
      readonly el: Element;
      readonly role: string;
      readonly name: string;
      readonly text: string | null;
      readonly password: boolean;
      readonly rect: RectBox;
      readonly framePrefix: string;
    }> = [];

    const visit = (
      root: Element,
      framePrefix: string,
      offsetX: number,
      offsetY: number,
      insideRichEditor: boolean,
    ): void => {
      const isLeaf = root.childElementCount === 0 && !root.shadowRoot;
      const vis = getVisibility(root, isLeaf);
      if (vis.skipSubtree) return;

      const nextInsideRichEditor = insideRichEditor || matchesRichEditor(root);

      if (!vis.skipSelf) {
        let selectorOk = true;
        if (selectorFilter) {
          try {
            selectorOk = root.matches(selectorFilter);
          } catch {
            selectorOk = false;
          }
        }

        if (selectorOk) {
          const role = computeRole(root, nextInsideRichEditor);
          const roleOk = !roleFilter || role === roleFilter;

          if (roleOk) {
            const interactive = isInteractiveElement(root, role, nextInsideRichEditor);
            const isSemantic = LANDMARK_ROLES.has(role);
            const candidateForText =
              interactive || isSemantic || isLeaf || Boolean(selectorFilter) || Boolean(roleFilter);

            if (candidateForText) {
              const password = isPasswordInput(root, vis.style);
              let score = 0;
              let name = "";
              let text: string | null = null;

              if (!query) {
                if (selectorFilter || roleFilter || interactive || isSemantic) {
                  score = interactive ? 50 : 25;
                  name = computeAccessibleName(root, role, labelCache);
                }
              } else {
                const placeholder = cleanWhitespace(root.getAttribute("placeholder") ?? "");
                const ariaLabel = cleanWhitespace(root.getAttribute("aria-label") ?? "");
                const title = cleanWhitespace(root.getAttribute("title") ?? "");
                const href = root.tagName === "A" ? (root.getAttribute("href") ?? "") : "";
                const val = password
                  ? ""
                  : getElementDisplayValue(root, role, nextInsideRichEditor, vis.style);

                const ariaLower = ariaLabel.toLowerCase();
                const placeholderLower = placeholder.toLowerCase();
                const titleLower = title.toLowerCase();
                const hrefLower = href.toLowerCase();
                const valLower = val.toLowerCase();
                const checkDescendantText =
                  isLeaf ||
                  interactive ||
                  TEXT_NAME_ROLES.has(role) ||
                  Boolean(selectorFilter) ||
                  Boolean(roleFilter);
                const rawMayMatch =
                  !password &&
                  checkDescendantText &&
                  (root.shadowRoot !== null ||
                    root.tagName === "IMG" ||
                    (root.textContent ?? "").toLowerCase().includes(query));

                const attrMayMatch =
                  ariaLower.includes(query) ||
                  placeholderLower.includes(query) ||
                  titleLower.includes(query) ||
                  hrefLower.includes(query) ||
                  valLower.includes(query) ||
                  root.hasAttribute("aria-labelledby") ||
                  root.hasAttribute("alt") ||
                  (FORM_CONTROL_TAGS.has(root.tagName) &&
                    Boolean(root.id || root.closest("label")));

                if (rawMayMatch || attrMayMatch) {
                  name = computeAccessibleName(root, role, labelCache);
                  const nameLower = name.toLowerCase();
                  let textLower = "";
                  if (rawMayMatch) {
                    text = truncateText(collectVisibleText(root, 160), 160);
                    textLower = text.toLowerCase();
                  }

                  if (nameLower === query) score = 100;
                  else if (
                    ariaLower === query ||
                    placeholderLower === query ||
                    (textLower !== "" && textLower === query)
                  ) {
                    score = 90;
                  } else if (nameLower.startsWith(query)) score = 75;
                  else if (nameLower.includes(query)) score = 60;
                  else if (
                    ariaLower.includes(query) ||
                    placeholderLower.includes(query) ||
                    titleLower.includes(query) ||
                    valLower.includes(query)
                  ) {
                    score = 50;
                  } else if (text !== null && textLower.includes(query)) {
                    // Penalize giant ancestor wrappers so leaf targets rank first.
                    score = text.length <= query.length * 3 + 24 ? 48 : 20;
                  } else if (hrefLower.includes(query)) {
                    score = 35;
                  }

                  if (score > 0 && interactive) score += 15;
                  if (score > 0 && !role && !selectorFilter && root.childElementCount > 0) {
                    score = Math.max(1, score - 25);
                  }
                }
              }

              if (score > 0) {
                const rawRect = vis.rect ?? getRectSafe(root);
                scored.push({
                  score,
                  el: root,
                  role: role || root.tagName.toLowerCase(),
                  name,
                  text,
                  password,
                  rect: {
                    x: Math.round(rawRect.x + offsetX),
                    y: Math.round(rawRect.y + offsetY),
                    width: Math.round(rawRect.width),
                    height: Math.round(rawRect.height),
                  },
                  framePrefix,
                });
              }
            }
          }
        }
      }

      if (root.shadowRoot) {
        for (
          let child = root.shadowRoot.firstElementChild;
          child;
          child = child.nextElementSibling
        ) {
          visit(child, framePrefix, offsetX, offsetY, nextInsideRichEditor);
        }
      }
      if (isIframeEl(root)) {
        const { doc } = getIframeContentDoc(root);
        if (doc) {
          const frameRect = getRectSafe(root);
          const body = doc.body ?? doc.documentElement;
          if (body) {
            visit(
              body,
              getFramePrefixForDoc(doc),
              offsetX + frameRect.x,
              offsetY + frameRect.y,
              false,
            );
          }
        }
        return;
      }
      for (let child = root.firstElementChild; child; child = child.nextElementSibling) {
        visit(child, framePrefix, offsetX, offsetY, nextInsideRichEditor);
      }
    };

    const startEl = document.body ?? document.documentElement;
    if (startEl) visit(startEl, "", 0, 0, false);

    scored.sort((a, b) => b.score - a.score);
    const matches: FindMatch[] = scored.slice(0, limit).map((item) => {
      const ref = assignRef(item.el, item.role, item.name, item.framePrefix);
      const text = item.password
        ? ""
        : (item.text ?? truncateText(collectVisibleText(item.el, 160), 160));
      return {
        ref,
        role: item.role,
        name: item.name,
        tag: item.el.tagName.toLowerCase(),
        text,
        rect: item.rect,
        state: getElementStates(item.el),
      };
    });

    return { matches };
  };

  const runReadText = (params: Record<string, unknown> = {}) => {
    const includeLinks = params.includeLinks === true;
    const maxChars =
      typeof params.maxChars === "number" && params.maxChars > 0
        ? Math.floor(params.maxChars)
        : 30_000;

    let root: Element | null = null;
    if (typeof params.selector === "string" && params.selector.trim().length > 0) {
      root = querySelectorDeep(document, params.selector);
      if (!root) throw new Error(`No element matched selector "${params.selector}".`);
    } else {
      root =
        document.querySelector("main") ??
        document.querySelector('[role="main"]') ??
        document.querySelector("article") ??
        document.body ??
        document.documentElement;
    }

    const chunks: string[] = [];

    const walk = (node: Node): void => {
      if (node.nodeType === 3) {
        const text = cleanWhitespace(node.nodeValue ?? "");
        if (text) chunks.push(text, " ");
        return;
      }
      if (node.nodeType !== 1) return;
      const el = node as Element;
      const isLeaf = el.childElementCount === 0 && !el.shadowRoot;
      const vis = getVisibility(el, isLeaf);
      if (vis.skipSubtree) return;
      if (isPasswordInput(el, vis.style)) return;

      const tag = el.tagName;
      if (tag === "BR") {
        chunks.push("\n");
        return;
      }

      if (!vis.skipSelf) {
        const headingMatch = /^H([1-6])$/.exec(tag);
        if (headingMatch) {
          const level = Number(headingMatch[1]);
          const headingText = collectVisibleText(el, 300);
          if (headingText) {
            chunks.push(`\n\n${"#".repeat(level)} ${headingText}\n\n`);
          }
          return;
        }

        if (tag === "A" && includeLinks && el.hasAttribute("href")) {
          const linkText = collectVisibleText(el, 200);
          const href = (el.getAttribute("href") ?? "").trim();
          if (linkText && href) {
            chunks.push(`[${linkText}](${redactUrl(href, location.href)}) `);
            return;
          }
        }

        if (tag === "LI") {
          chunks.push("\n- ");
          if (el.shadowRoot) {
            for (let child = el.shadowRoot.firstChild; child; child = child.nextSibling)
              walk(child);
          }
          for (let child = el.firstChild; child; child = child.nextSibling) walk(child);
          chunks.push("\n");
          return;
        }
      }

      const isBlock = BLOCK_TAGS.has(tag);
      if (isBlock) chunks.push("\n");
      if (el.shadowRoot) {
        for (let child = el.shadowRoot.firstChild; child; child = child.nextSibling) walk(child);
      }
      if (isIframeEl(el)) {
        const { doc } = getIframeContentDoc(el);
        const body = doc?.body ?? doc?.documentElement;
        if (body) walk(body);
      } else {
        for (let child = el.firstChild; child; child = child.nextSibling) walk(child);
      }
      if (isBlock) chunks.push("\n");
    };

    if (root) walk(root);

    const normalized = chunks
      .join("")
      .replace(/[ \t]+\n/g, "\n")
      .replace(/\n[ \t]+/g, "\n")
      .replace(/[ \t]{2,}/g, " ")
      .replace(/\n{3,}/g, "\n\n")
      .trim();

    const truncated = normalized.length > maxChars;
    const text = truncated ? normalized.slice(0, maxChars).trimEnd() : normalized;

    return {
      url: redactUrl(location.href),
      title: document.title,
      text,
      truncated,
    };
  };

  const scrollSingleIntoView = (el: Element): void => {
    if (typeof el.scrollIntoView !== "function") return;
    try {
      el.scrollIntoView({ block: "center", inline: "center", behavior: "instant" });
    } catch {
      try {
        el.scrollIntoView(true);
      } catch {
        // Ignore non-scrollable environments.
      }
    }
  };

  const scrollElementIntoViewSafe = (el: Element): void => {
    // Scroll enclosing same-origin iframes into view top-down before computing viewport coordinates.
    const frames: Element[] = [];
    let doc: Document | null = el.ownerDocument;
    while (doc && doc !== document) {
      let frame: Element | null = null;
      try {
        frame = doc.defaultView?.frameElement ?? null;
      } catch {
        break;
      }
      if (!frame) break;
      frames.push(frame);
      doc = frame.ownerDocument;
    }
    for (let i = frames.length - 1; i >= 0; i--) {
      const frame = frames[i];
      if (frame) scrollSingleIntoView(frame);
    }
    scrollSingleIntoView(el);
  };

  const deepElementFromPoint = (doc: Document, x: number, y: number): Element | null => {
    if (typeof doc.elementFromPoint !== "function") return null;
    let curX = x;
    let curY = y;
    let hit = doc.elementFromPoint(curX, curY);
    for (let guard = 0; hit && guard < 16; guard++) {
      if (hit.shadowRoot && typeof hit.shadowRoot.elementFromPoint === "function") {
        const inner = hit.shadowRoot.elementFromPoint(curX, curY);
        if (inner && inner !== hit) {
          hit = inner;
          continue;
        }
      }
      if (isIframeEl(hit)) {
        const { doc: frameDoc } = getIframeContentDoc(hit);
        if (frameDoc && typeof frameDoc.elementFromPoint === "function") {
          const frameRect = getRectSafe(hit);
          curX -= frameRect.x;
          curY -= frameRect.y;
          const inner = frameDoc.elementFromPoint(curX, curY);
          if (inner) {
            hit = inner;
            continue;
          }
        }
      }
      break;
    }
    return hit;
  };

  const isComposedDescendant = (ancestor: Element, node: Node | null): boolean => {
    let current: Node | null = node;
    while (current) {
      if (current === ancestor) return true;
      if (current.parentNode) {
        current = current.parentNode;
      } else if (isShadowRootNode(current)) {
        current = current.host;
      } else {
        return false;
      }
    }
    return false;
  };

  const isRelatedWrapper = (hit: Element, target: Element): boolean => {
    if (hit === target) return true;
    if (isOverlayHost(hit)) return true;
    if (isComposedDescendant(target, hit)) return true;
    if (isComposedDescendant(hit, target)) {
      const hitRole = computeRole(hit);
      if (hit.tagName === "LABEL" || isInteractiveElement(hit, hitRole)) return true;
    }
    if (hit.tagName === "LABEL" && target.id && hit.getAttribute("for") === target.id) {
      return true;
    }
    return false;
  };

  const findAnchorHref = (el: Element): string | null => {
    let cur: Element | null = el;
    while (cur) {
      if ((cur.tagName === "A" || cur.tagName === "AREA") && cur.hasAttribute("href")) {
        return cur.getAttribute("href");
      }
      if (cur.parentElement) {
        cur = cur.parentElement;
      } else {
        const root = cur.getRootNode();
        cur = isShadowRootNode(root) ? root.host : null;
      }
    }
    return null;
  };

  const getLinkHrefInfo = (
    el: Element,
  ): { readonly unsafeHref?: string; readonly linkHref?: string } => {
    const rawAttr = findAnchorHref(el);
    if (rawAttr === null) return {};
    // Strip ASCII control characters browsers ignore during URL parsing.
    const raw = rawAttr.replace(/[\u0000-\u001f\u007f]/g, "").trim();
    if (!raw || raw.startsWith("#")) return {};
    const baseHref = el.ownerDocument?.baseURI || location.href;
    const schemeMatch = /^([a-zA-Z][a-zA-Z0-9+.-]*):/.exec(raw);
    if (!schemeMatch) {
      try {
        const resolved = new URL(raw, baseHref);
        if (resolved.protocol === "http:" || resolved.protocol === "https:") {
          return { linkHref: redactUrl(resolved.href) };
        }
        if (
          resolved.protocol === "about:" &&
          resolved.pathname.toLowerCase() === "blank" &&
          resolved.search === "" &&
          resolved.hash === ""
        ) {
          return {};
        }
        return { unsafeHref: truncateText(raw, 200) };
      } catch {
        return {};
      }
    }
    const scheme = (schemeMatch[1] ?? "").toLowerCase();
    if (scheme === "http" || scheme === "https") {
      try {
        const resolved = new URL(raw, baseHref);
        if (resolved.protocol === "http:" || resolved.protocol === "https:") {
          return { linkHref: redactUrl(resolved.href) };
        }
      } catch {
        // Ignore malformed http(s) href.
      }
      return {};
    }
    if (scheme === "about" && raw.slice(6).toLowerCase() === "blank") return {};
    return { unsafeHref: truncateText(raw, 200) };
  };

  const runResolveRef = (params: Record<string, unknown> = {}) => {
    const resolved = resolveTarget(params.ref, params.selector);
    if (!resolved.el) {
      return { found: false, reason: resolved.reason };
    }
    const el = resolved.el;
    if (params.scrollIntoView !== false) {
      scrollElementIntoViewSafe(el);
    }

    const rect = getViewportRect(el);
    const cx = Math.round(rect.x + rect.width / 2);
    const cy = Math.round(rect.y + rect.height / 2);
    const probePoints: Array<readonly [number, number]> = [[cx, cy]];
    if (rect.width >= 4 && rect.height >= 4) {
      const x25 = Math.round(rect.x + rect.width * 0.25);
      const x75 = Math.round(rect.x + rect.width * 0.75);
      const y25 = Math.round(rect.y + rect.height * 0.25);
      const y75 = Math.round(rect.y + rect.height * 0.75);
      probePoints.push([x25, y25], [x75, y25], [x25, y75], [x75, y75]);
    }

    let targetX = cx;
    let targetY = cy;
    let firstOccluder: Element | null = null;
    let clearPointFound = false;

    for (const [px, py] of probePoints) {
      const hit = deepElementFromPoint(document, px, py);
      if (!hit || isRelatedWrapper(hit, el)) {
        targetX = px;
        targetY = py;
        clearPointFound = true;
        break;
      }
      if (!firstOccluder) firstOccluder = hit;
    }

    const role = computeRole(el);
    const name = computeAccessibleName(el, role);
    const ref =
      resolved.ref ??
      assignRef(el, role || el.tagName.toLowerCase(), name, getFramePrefixForDoc(el.ownerDocument));

    let occludedBy:
      | {
          readonly tag: string;
          readonly role: string;
          readonly name: string;
          readonly text: string;
        }
      | undefined;
    if (!clearPointFound && firstOccluder) {
      const hitRole = computeRole(firstOccluder);
      occludedBy = {
        tag: firstOccluder.tagName.toLowerCase(),
        role: hitRole,
        name: computeAccessibleName(firstOccluder, hitRole),
        text: isPasswordInput(firstOccluder)
          ? ""
          : truncateText(collectVisibleText(firstOccluder, 80), 80),
      };
    }

    const { unsafeHref, linkHref } = getLinkHrefInfo(el);

    return {
      found: true,
      ref,
      x: targetX,
      y: targetY,
      rect: {
        x: Math.round(rect.x),
        y: Math.round(rect.y),
        width: Math.round(rect.width),
        height: Math.round(rect.height),
      },
      tag: el.tagName.toLowerCase(),
      role,
      name,
      disabled: isDisabled(el),
      isContentEditable: isRichTextOrContentEditable(el),
      ...(occludedBy ? { occludedBy } : {}),
      ...(unsafeHref ? { unsafeHref } : {}),
      ...(linkHref ? { linkHref } : {}),
    };
  };

  const runFocus = (params: Record<string, unknown> = {}) => {
    const resolved = resolveTarget(params.ref, params.selector);
    if (!resolved.el) throw new Error(resolved.reason);
    const el = resolved.el;
    scrollElementIntoViewSafe(el);
    if (typeof (el as HTMLElement).focus === "function") {
      (el as HTMLElement).focus();
    }
    const role = computeRole(el);
    const name = computeAccessibleName(el, role);
    return {
      focused: true,
      tag: el.tagName.toLowerCase(),
      role,
      name,
    };
  };

  const dispatchInputAndChange = (el: Element, data: string): void => {
    const win = el.ownerDocument?.defaultView ?? globalThis;
    const InputEventCtor =
      typeof win.InputEvent === "function"
        ? win.InputEvent
        : typeof InputEvent === "function"
          ? InputEvent
          : null;
    const EventCtor = typeof win.Event === "function" ? win.Event : Event;
    const inputEvt = InputEventCtor
      ? new InputEventCtor("input", {
          bubbles: true,
          composed: true,
          inputType: "insertText",
          data,
        })
      : new EventCtor("input", { bubbles: true, composed: true });
    el.dispatchEvent(inputEvt);
    el.dispatchEvent(new EventCtor("change", { bubbles: true, composed: true }));
  };

  const setNativeValue = (el: HTMLInputElement | HTMLTextAreaElement, value: string): void => {
    const win = el.ownerDocument?.defaultView ?? globalThis;
    const proto = isTextAreaEl(el)
      ? (win.HTMLTextAreaElement ?? HTMLTextAreaElement)?.prototype
      : (win.HTMLInputElement ?? HTMLInputElement)?.prototype;
    const setter = proto ? Object.getOwnPropertyDescriptor(proto, "value")?.set : undefined;
    if (setter) {
      setter.call(el, value);
    } else {
      el.value = value;
    }
  };

  const selectNativeOption = (
    selectEl: HTMLSelectElement,
    criteria: { value?: string; label?: string; index?: number },
  ) => {
    const options = Array.from(selectEl.options);
    let matched: HTMLOptionElement | undefined;
    let matchedIndex = -1;

    const getOptionLabel = (opt: HTMLOptionElement): string =>
      cleanWhitespace(opt.label || opt.getAttribute("label") || opt.textContent || "");

    if (typeof criteria.index === "number") {
      if (criteria.index >= 0 && criteria.index < options.length) {
        matched = options[criteria.index];
        matchedIndex = criteria.index;
      }
    } else if (typeof criteria.value === "string") {
      const idx = options.findIndex((opt) => opt.value === criteria.value);
      if (idx >= 0) {
        matched = options[idx];
        matchedIndex = idx;
      }
    } else if (typeof criteria.label === "string") {
      const needle = cleanWhitespace(criteria.label);
      const needleLower = needle.toLowerCase();
      let idx = options.findIndex(
        (opt) =>
          getOptionLabel(opt) === needle || cleanWhitespace(opt.textContent || "") === needle,
      );
      if (idx < 0) {
        idx = options.findIndex((opt) => getOptionLabel(opt).toLowerCase().includes(needleLower));
      }
      if (idx >= 0) {
        matched = options[idx];
        matchedIndex = idx;
      }
    }

    if (!matched) {
      const available = options
        .slice(0, 10)
        .map((opt, idx) => `${idx}:${opt.value}("${getOptionLabel(opt)}")`)
        .join(", ");
      throw new Error(`No matching <option> found. Available options: ${available}`);
    }

    const win = selectEl.ownerDocument?.defaultView ?? globalThis;
    const proto = (win.HTMLSelectElement ?? HTMLSelectElement)?.prototype;
    const valueSetter = proto ? Object.getOwnPropertyDescriptor(proto, "value")?.set : undefined;
    matched.selected = true;
    if (valueSetter) valueSetter.call(selectEl, matched.value);
    else selectEl.value = matched.value;
    selectEl.selectedIndex = matchedIndex;

    dispatchInputAndChange(selectEl, matched.value);
    return {
      selected: true,
      value: matched.value,
      label: getOptionLabel(matched),
      index: matchedIndex,
    };
  };

  const runFill = (params: Record<string, unknown> = {}) => {
    const resolved = resolveTarget(params.ref, params.selector);
    if (!resolved.el) throw new Error(resolved.reason);
    const el = resolved.el;
    const value = typeof params.value === "string" ? params.value : String(params.value ?? "");
    const clear = params.clear !== false;
    const submit = params.submit === true;
    const pressEnter = params.pressEnter === true;
    const slowly = params.slowly === true;

    scrollElementIntoViewSafe(el);
    if (typeof (el as HTMLElement).focus === "function") {
      (el as HTMLElement).focus();
    }

    const editable = isRichTextOrContentEditable(el);
    if (editable || slowly) {
      const rect = getViewportRect(el);
      return {
        needsCdpInput: true,
        x: Math.round(rect.x + rect.width / 2),
        y: Math.round(rect.y + rect.height / 2),
        clear,
        isContentEditable: editable,
      };
    }

    if (isSelectEl(el)) {
      selectNativeOption(el, { value });
      return { filled: true, tag: "select", type: "select", needsEnterKey: pressEnter };
    }

    if (isInputEl(el)) {
      const inputType = getInputType(el);
      if (inputType === "checkbox" || inputType === "radio") {
        const nextChecked =
          inputType === "radio"
            ? value.toLowerCase() !== "false"
            : value.toLowerCase() === "true" || value === "1" || value.toLowerCase() === "on";
        const win = el.ownerDocument?.defaultView ?? globalThis;
        const proto = (win.HTMLInputElement ?? HTMLInputElement)?.prototype;
        const checkedSetter = proto
          ? Object.getOwnPropertyDescriptor(proto, "checked")?.set
          : undefined;
        if (checkedSetter) checkedSetter.call(el, nextChecked);
        else el.checked = nextChecked;
        dispatchInputAndChange(el, String(nextChecked));
      } else {
        const nextValue = clear ? value : `${el.value}${value}`;
        setNativeValue(el, nextValue);
        dispatchInputAndChange(el, value);
      }
      if (submit) {
        const form = el.form ?? el.closest("form");
        if (form) {
          if (typeof form.requestSubmit === "function") form.requestSubmit();
          else form.submit();
        }
      }
      return { filled: true, tag: "input", type: inputType, needsEnterKey: pressEnter };
    }

    if (isTextAreaEl(el)) {
      const nextValue = clear ? value : `${el.value}${value}`;
      setNativeValue(el, nextValue);
      dispatchInputAndChange(el, value);
      if (submit) {
        const form = el.form ?? el.closest("form");
        if (form) {
          if (typeof form.requestSubmit === "function") form.requestSubmit();
          else form.submit();
        }
      }
      return { filled: true, tag: "textarea", type: "textarea", needsEnterKey: pressEnter };
    }

    throw new Error(`Element <${el.tagName.toLowerCase()}> is not fillable.`);
  };

  const selectAriaOptionFromList = (
    options: ReadonlyArray<Element>,
    criteria: { value?: string; label?: string; index?: number },
  ) => {
    let matched: Element | undefined;
    let matchedIndex = -1;
    if (typeof criteria.index === "number") {
      matched = options[criteria.index];
      matchedIndex = matched ? criteria.index : -1;
    } else if (typeof criteria.value === "string") {
      matchedIndex = options.findIndex((opt) => {
        const dataVal = opt.getAttribute("data-value") ?? opt.getAttribute("value");
        return dataVal === criteria.value || collectVisibleText(opt, 120) === criteria.value;
      });
      matched = matchedIndex >= 0 ? options[matchedIndex] : undefined;
    } else if (typeof criteria.label === "string") {
      const needle = cleanWhitespace(criteria.label).toLowerCase();
      matchedIndex = options.findIndex((opt) => {
        const text = cleanWhitespace(
          computeAccessibleName(opt, "option") || collectVisibleText(opt, 120),
        );
        return text.toLowerCase() === needle;
      });
      if (matchedIndex < 0) {
        matchedIndex = options.findIndex((opt) => {
          const text = cleanWhitespace(
            computeAccessibleName(opt, "option") || collectVisibleText(opt, 120),
          );
          return text.toLowerCase().includes(needle);
        });
      }
      matched = matchedIndex >= 0 ? options[matchedIndex] : undefined;
    }

    if (!matched) {
      throw new Error("No matching ARIA option found.");
    }
    if (typeof (matched as HTMLElement).click === "function") {
      (matched as HTMLElement).click();
    }
    const labelText = cleanWhitespace(
      computeAccessibleName(matched, "option") || collectVisibleText(matched, 120),
    );
    return {
      selected: true,
      value: matched.getAttribute("data-value") ?? labelText,
      label: labelText,
      index: matchedIndex,
    };
  };

  const runSelectOption = (params: Record<string, unknown> = {}) => {
    const resolved = resolveTarget(params.ref, params.selector);
    if (!resolved.el) throw new Error(resolved.reason);
    const el = resolved.el;
    scrollElementIntoViewSafe(el);

    const criteria = {
      ...(typeof params.value === "string" ? { value: params.value } : {}),
      ...(typeof params.label === "string" ? { label: params.label } : {}),
      ...(typeof params.index === "number" ? { index: params.index } : {}),
    };

    if (isSelectEl(el)) {
      return selectNativeOption(el, criteria);
    }

    const role = computeRole(el);
    if (role === "combobox" || role === "listbox") {
      const root = el.getRootNode();
      const findOptions = (): Element[] => {
        const ownedIds = el.getAttribute("aria-controls") ?? el.getAttribute("aria-owns") ?? "";
        const containers: Array<Document | ShadowRoot | Element> = [];
        if (ownedIds && (isDocumentNode(root) || isShadowRootNode(root))) {
          for (const id of ownedIds.split(/\s+/)) {
            if (!id) continue;
            const target = isDocumentNode(root)
              ? root.getElementById(id)
              : root.querySelector(`#${cssEscape(id)}`);
            if (target) containers.push(target);
          }
        }
        containers.push(el);
        const seen = new Set<Element>();
        const found: Element[] = [];
        const addFrom = (container: Document | ShadowRoot | Element) => {
          const list = container.querySelectorAll('[role="option"]');
          for (let i = 0; i < list.length; i++) {
            const opt = list[i];
            if (opt && !seen.has(opt) && !isOverlayHost(opt)) {
              seen.add(opt);
              found.push(opt);
            }
          }
        };
        for (const container of containers) addFrom(container);
        if (found.length === 0) {
          if (isShadowRootNode(root)) addFrom(root);
          addFrom(el.ownerDocument);
        }
        return found.filter((opt) => !isElementHidden(opt));
      };

      let options = findOptions();
      if (
        options.length === 0 &&
        role === "combobox" &&
        typeof (el as HTMLElement).click === "function"
      ) {
        (el as HTMLElement).click();
        options = findOptions();
        if (options.length === 0) {
          return new Promise<ReturnType<typeof selectAriaOptionFromList>>((resolve, reject) => {
            let settled = false;
            const observers: MutationObserver[] = [];
            let timerId: ReturnType<typeof setTimeout> | undefined;

            const cleanup = () => {
              for (const obs of observers) obs.disconnect();
              observers.length = 0;
              if (timerId !== undefined) clearTimeout(timerId);
            };

            const trySelect = (finalAttempt: boolean) => {
              if (settled) return;
              const mounted = findOptions();
              if (mounted.length === 0 && !finalAttempt) return;
              settled = true;
              cleanup();
              try {
                resolve(selectAriaOptionFromList(mounted, criteria));
              } catch (err) {
                reject(err);
              }
            };

            if (typeof MutationObserver === "function") {
              const observeTargets: Node[] = [];
              const docEl = el.ownerDocument?.documentElement ?? document.documentElement;
              if (docEl) observeTargets.push(docEl);
              if (isShadowRootNode(root)) observeTargets.push(root);
              for (const target of observeTargets) {
                const obs = new MutationObserver(() => trySelect(false));
                obs.observe(target, { childList: true, subtree: true, attributes: true });
                observers.push(obs);
              }
            }

            timerId = setTimeout(() => trySelect(true), PORTAL_OPTION_WAIT_MS);
          });
        }
      }

      return selectAriaOptionFromList(options, criteria);
    }

    throw new Error(
      `Element <${el.tagName.toLowerCase()}> is not a <select>, combobox, or listbox.`,
    );
  };

  const getWindowScrollMetrics = () => {
    const docEl = document.documentElement;
    const viewportWidth = window.innerWidth || docEl?.clientWidth || 0;
    const viewportHeight = window.innerHeight || docEl?.clientHeight || 0;
    const scrollX = Math.round(window.scrollX ?? docEl?.scrollLeft ?? 0);
    const scrollY = Math.round(window.scrollY ?? docEl?.scrollTop ?? 0);
    const maxScrollX = Math.max(0, (docEl?.scrollWidth ?? 0) - viewportWidth);
    const maxScrollY = Math.max(0, (docEl?.scrollHeight ?? 0) - viewportHeight);
    return { scrollX, scrollY, maxScrollX, maxScrollY };
  };

  const getVisibleCenter = (el: Element): { readonly x: number; readonly y: number } => {
    const docEl = document.documentElement;
    const vw = window.innerWidth || docEl?.clientWidth || 800;
    const vh = window.innerHeight || docEl?.clientHeight || 600;
    const rect = getViewportRect(el);
    if (rect.width <= 0 && rect.height <= 0) {
      return { x: Math.round(vw / 2), y: Math.round(vh / 2) };
    }
    const visLeft = Math.max(0, rect.x);
    const visRight = Math.min(vw, rect.x + rect.width);
    const visTop = Math.max(0, rect.y);
    const visBottom = Math.min(vh, rect.y + rect.height);
    const x =
      visRight > visLeft
        ? Math.round((visLeft + visRight) / 2)
        : Math.round(rect.x + rect.width / 2);
    const y =
      visBottom > visTop
        ? Math.round((visTop + visBottom) / 2)
        : Math.round(rect.y + rect.height / 2);
    return { x, y };
  };

  const runScroll = (params: Record<string, unknown> = {}) => {
    if (typeof params.toRef === "string" && params.toRef.trim().length > 0) {
      const resolved = resolveTarget(params.toRef, undefined);
      if (!resolved.el) throw new Error(resolved.reason);
      const before = getWindowScrollMetrics();
      scrollElementIntoViewSafe(resolved.el);
      const after = getWindowScrollMetrics();
      const center = getVisibleCenter(resolved.el);
      return {
        ...after,
        moved: after.scrollX !== before.scrollX || after.scrollY !== before.scrollY,
        x: center.x,
        y: center.y,
      };
    }

    const direction = typeof params.direction === "string" ? params.direction : "down";

    if (params.ref !== undefined || params.selector !== undefined) {
      const resolved = resolveTarget(params.ref, params.selector);
      if (!resolved.el) throw new Error(resolved.reason);
      const el = resolved.el;
      const beforeX = Math.round(el.scrollLeft);
      const beforeY = Math.round(el.scrollTop);
      const axisSize =
        direction === "left" || direction === "right"
          ? el.clientWidth || window.innerWidth || 800
          : el.clientHeight || window.innerHeight || 600;
      const amount =
        typeof params.amount === "number" && Number.isFinite(params.amount)
          ? params.amount
          : Math.round(axisSize * 0.75);

      if (direction === "top") el.scrollTop = 0;
      else if (direction === "bottom") el.scrollTop = el.scrollHeight;
      else if (direction === "up") el.scrollTop -= amount;
      else if (direction === "down") el.scrollTop += amount;
      else if (direction === "left") el.scrollLeft -= amount;
      else if (direction === "right") el.scrollLeft += amount;

      const afterX = Math.round(el.scrollLeft);
      const afterY = Math.round(el.scrollTop);
      const center = getVisibleCenter(el);

      return {
        scrollX: afterX,
        scrollY: afterY,
        maxScrollX: Math.max(0, el.scrollWidth - el.clientWidth),
        maxScrollY: Math.max(0, el.scrollHeight - el.clientHeight),
        moved: afterX !== beforeX || afterY !== beforeY,
        x: center.x,
        y: center.y,
      };
    }

    const docEl = document.documentElement;
    const viewportHeight = window.innerHeight || docEl?.clientHeight || 600;
    const viewportWidth = window.innerWidth || docEl?.clientWidth || 800;
    const amount =
      typeof params.amount === "number" && Number.isFinite(params.amount)
        ? params.amount
        : Math.round(
            (direction === "left" || direction === "right" ? viewportWidth : viewportHeight) * 0.75,
          );

    const before = getWindowScrollMetrics();

    if (direction === "top") window.scrollTo(window.scrollX ?? 0, 0);
    else if (direction === "bottom") window.scrollTo(window.scrollX ?? 0, docEl?.scrollHeight ?? 0);
    else if (direction === "up") window.scrollBy(0, -amount);
    else if (direction === "down") window.scrollBy(0, amount);
    else if (direction === "left") window.scrollBy(-amount, 0);
    else if (direction === "right") window.scrollBy(amount, 0);

    const after = getWindowScrollMetrics();
    return {
      ...after,
      moved: after.scrollX !== before.scrollX || after.scrollY !== before.scrollY,
      x: Math.round(viewportWidth / 2),
      y: Math.round(viewportHeight / 2),
    };
  };

  const runWaitFor = (params: Record<string, unknown> = {}) => {
    const text = typeof params.text === "string" ? params.text : undefined;
    const textGone = typeof params.textGone === "string" ? params.textGone : undefined;
    const selector = typeof params.selector === "string" ? params.selector : undefined;
    const selectorGone = typeof params.selectorGone === "string" ? params.selectorGone : undefined;
    const urlIncludes = typeof params.urlIncludes === "string" ? params.urlIncludes : undefined;
    const timeoutMs =
      typeof params.timeoutMs === "number" && params.timeoutMs > 0
        ? Math.min(60_000, Math.floor(params.timeoutMs))
        : 10_000;

    if (!text && !textGone && !selector && !selectorGone && !urlIncludes) {
      throw new Error(
        "waitFor requires at least one condition (text, textGone, selector, selectorGone, or urlIncludes).",
      );
    }

    const textTokens = text !== undefined ? text.split(/\s+/).filter(Boolean) : [];
    const textGoneTokens = textGone !== undefined ? textGone.split(/\s+/).filter(Boolean) : [];

    const hasOpenShadowRoot = (root: Element): boolean => {
      const stack: Element[] = [root];
      let visited = 0;
      while (stack.length > 0) {
        const current = stack.pop()!;
        if (current.shadowRoot) return true;
        if (++visited >= 20_000) return true;
        for (let child = current.firstElementChild; child; child = child.nextElementSibling) {
          stack.push(child);
        }
      }
      return false;
    };

    const check = (): boolean => {
      if (urlIncludes !== undefined && !location.href.includes(urlIncludes)) return false;
      if (selector !== undefined) {
        const el = querySelectorDeep(document, selector);
        if (!el || isElementHidden(el)) return false;
      }
      if (selectorGone !== undefined) {
        const el = querySelectorDeep(document, selectorGone);
        if (el && !isElementHidden(el)) return false;
      }
      if (text !== undefined || textGone !== undefined) {
        const root = document.body ?? document.documentElement;
        if (!root) return text === undefined;
        const rawText = root.textContent ?? "";
        const hasEmbeddedRoots =
          (typeof document.getElementsByTagName === "function" &&
            document.getElementsByTagName("iframe").length > 0) ||
          hasOpenShadowRoot(root);
        if (text !== undefined && !hasEmbeddedRoots) {
          const allTokensPresent =
            textTokens.length === 0
              ? rawText.includes(text)
              : textTokens.every((token) => rawText.includes(token));
          if (!allTokensPresent) return false;
        }
        if (text === undefined && textGone !== undefined && !hasEmbeddedRoots) {
          const goneTokensPresent =
            textGoneTokens.length === 0
              ? rawText.includes(textGone)
              : textGoneTokens.every((token) => rawText.includes(token));
          if (!goneTokensPresent) return true;
        }
        const visible = collectVisibleText(root, 200_000);
        if (text !== undefined && !visible.includes(text)) return false;
        if (textGone !== undefined && visible.includes(textGone)) return false;
      }
      return true;
    };

    const start = nowMs();
    if (check()) {
      return { matched: true, elapsedMs: 0 };
    }

    return new Promise<{
      readonly matched: boolean;
      readonly timedOut?: boolean;
      readonly elapsedMs: number;
    }>((resolve) => {
      let settled = false;
      const observers: MutationObserver[] = [];
      let throttleTimer: ReturnType<typeof setTimeout> | undefined;
      let intervalId: ReturnType<typeof setInterval> | undefined;
      let timerId: ReturnType<typeof setTimeout> | undefined;

      const finish = (matched: boolean) => {
        if (settled) return;
        settled = true;
        for (const obs of observers) obs.disconnect();
        observers.length = 0;
        if (throttleTimer !== undefined) clearTimeout(throttleTimer);
        if (intervalId !== undefined) clearInterval(intervalId);
        if (timerId !== undefined) clearTimeout(timerId);
        const elapsedMs = Math.round(nowMs() - start);
        resolve(
          matched ? { matched: true, elapsedMs } : { matched: false, timedOut: true, elapsedMs },
        );
      };

      const evaluate = () => {
        if (settled) return;
        try {
          if (check()) finish(true);
        } catch {
          // Ignore transient DOM state during mutations.
        }
      };

      const scheduleEvaluate = () => {
        if (settled || throttleTimer !== undefined) return;
        throttleTimer = setTimeout(() => {
          throttleTimer = undefined;
          evaluate();
        }, WAIT_MUTATION_THROTTLE_MS);
      };

      if (typeof MutationObserver === "function" && document.documentElement) {
        const observeRoot = (target: Node) => {
          const obs = new MutationObserver(scheduleEvaluate);
          obs.observe(target, {
            childList: true,
            subtree: true,
            attributes: true,
            characterData: true,
          });
          observers.push(obs);
        };
        observeRoot(document.documentElement);
        const shadowStack: Element[] = [document.documentElement];
        let observedShadows = 0;
        let walked = 0;
        while (shadowStack.length > 0 && observedShadows < 64 && walked < 20_000) {
          const current = shadowStack.pop()!;
          walked++;
          if (current.shadowRoot) {
            observeRoot(current.shadowRoot);
            observedShadows++;
            for (
              let sChild = current.shadowRoot.firstElementChild;
              sChild;
              sChild = sChild.nextElementSibling
            ) {
              shadowStack.push(sChild);
            }
          }
          for (let child = current.firstElementChild; child; child = child.nextElementSibling) {
            shadowStack.push(child);
          }
        }
        if (typeof document.getElementsByTagName === "function") {
          const iframes = document.getElementsByTagName("iframe");
          for (let i = 0; i < iframes.length; i++) {
            const iframe = iframes[i];
            if (!iframe || !isIframeEl(iframe)) continue;
            const { doc } = getIframeContentDoc(iframe);
            if (doc?.documentElement) observeRoot(doc.documentElement);
          }
        }
      }

      intervalId = setInterval(evaluate, 200);
      timerId = setTimeout(() => finish(false), timeoutMs);
    });
  };

  const removeOverlaysByKind = (kind: string): void => {
    const hosts = document.querySelectorAll(`[${OVERLAY_ATTR}="${kind}"]`);
    for (let i = 0; i < hosts.length; i++) {
      hosts[i]?.remove();
    }
  };

  const runAnnotate = (params: Record<string, unknown> = {}) => {
    const show = params.show !== false;
    removeOverlaysByKind(MARKS_VALUE);
    if (!show) {
      return { shown: false, count: 0 };
    }

    // Always refresh interactive refs so newly scrolled or modal controls receive marks
    // while existing live elements keep their stable e1..eN ids via elToRef.
    runSnapshot({ mode: "interactive", maxChars: 12_000 });

    const host = document.createElement("div");
    host.setAttribute(OVERLAY_ATTR, MARKS_VALUE);
    host.style.cssText =
      "position:fixed;inset:0;pointer-events:none;z-index:2147483646;margin:0;padding:0;border:0;background:transparent;";

    const shadow = host.attachShadow({ mode: "closed" });
    const style = document.createElement("style");
    style.textContent =
      ".ambly-mark{position:fixed;font:700 10px/1.2 ui-monospace,SFMono-Regular,Menlo,Monaco,Consolas,monospace;padding:1px 4px;border-radius:3px;background:#0f172a;color:#f8fafc;border:1px solid #3b82f6;box-shadow:0 1px 3px rgba(0,0,0,0.45);white-space:nowrap;pointer-events:none;box-sizing:border-box;}";
    shadow.append(style);

    const vw = window.innerWidth || document.documentElement?.clientWidth || 1280;
    const vh = window.innerHeight || document.documentElement?.clientHeight || 800;
    const container = document.createElement("div");
    let count = 0;

    for (const [refId, entry] of refMap.entries()) {
      const el = entry.ref.deref();
      if (!el || !isConnectedToCurrentPage(el) || isElementHidden(el)) continue;
      if (!isInteractiveElement(el, entry.role)) continue;
      const rect = getViewportRect(el);
      if (rect.width <= 0 && rect.height <= 0) continue;
      if (rect.x + rect.width < 0 || rect.y + rect.height < 0 || rect.x > vw || rect.y > vh) {
        continue;
      }

      const badge = document.createElement("span");
      badge.className = "ambly-mark";
      badge.setAttribute("data-ref", refId);
      badge.textContent = refId;
      const left = Math.max(0, Math.min(vw - 28, Math.round(rect.x)));
      const top = Math.max(0, Math.min(vh - 16, Math.round(rect.y)));
      badge.style.left = `${left}px`;
      badge.style.top = `${top}px`;
      container.append(badge);
      count++;
    }

    shadow.append(container);
    (document.documentElement ?? document.body)?.append(host);
    return { shown: true, count };
  };

  const sendPauseMessage = (): void => {
    try {
      const chromeObj = Reflect.get(globalThis, "chrome");
      if (typeof chromeObj !== "object" || chromeObj === null) return;
      const runtime = Reflect.get(chromeObj, "runtime");
      if (typeof runtime !== "object" || runtime === null) return;
      const sendMessage = Reflect.get(runtime, "sendMessage");
      if (typeof sendMessage === "function") {
        void Promise.resolve(sendMessage.call(runtime, { type: "ambly:pause" })).catch(
          () => undefined,
        );
      }
    } catch {
      // Extension runtime may be unavailable in non-extension contexts.
    }
  };

  const clearIndicatorAutoHide = (): void => {
    if (indicatorAutoHideTimer !== undefined) {
      clearTimeout(indicatorAutoHideTimer);
      indicatorAutoHideTimer = undefined;
    }
  };

  const scheduleIndicatorAutoHide = (ms: number): void => {
    clearIndicatorAutoHide();
    indicatorAutoHideTimer = setTimeout(() => {
      indicatorAutoHideTimer = undefined;
      runIndicator({ active: false });
    }, ms);
  };

  const runIndicator = (params: Record<string, unknown> = {}) => {
    const active = params.active === true;
    const label = typeof params.label === "string" ? cleanWhitespace(params.label) : "";
    const autoHideMs =
      typeof params.autoHideMs === "number" && params.autoHideMs > 0
        ? Math.floor(params.autoHideMs)
        : 0;

    clearIndicatorAutoHide();

    if (!active) {
      indicatorState?.host.remove();
      indicatorState = null;
      removeOverlaysByKind(INDICATOR_VALUE);
      return { active: false };
    }

    if (indicatorState && indicatorState.host.isConnected) {
      indicatorState.labelEl.textContent = label;
      indicatorState.labelEl.hidden = label.length === 0;
      if (autoHideMs > 0) scheduleIndicatorAutoHide(autoHideMs);
      return { active: true };
    }

    removeOverlaysByKind(INDICATOR_VALUE);

    const host = document.createElement("div");
    host.setAttribute(OVERLAY_ATTR, INDICATOR_VALUE);
    host.style.cssText =
      "position:fixed;inset:0;pointer-events:none;z-index:2147483647;margin:0;padding:0;border:0;background:transparent;";

    const shadow = host.attachShadow({ mode: "closed" });
    const style = document.createElement("style");
    style.textContent = [
      ".frame{position:fixed;inset:0;border:2px solid rgba(37,99,235,0.75);box-shadow:inset 0 0 0 1px rgba(96,165,250,0.28);pointer-events:none;box-sizing:border-box;}",
      ".pill{position:fixed;right:14px;bottom:14px;display:inline-flex;align-items:center;gap:7px;padding:5px 7px 5px 10px;border-radius:999px;background:rgba(15,23,42,0.92);color:#f8fafc;font:500 12px/1.2 -apple-system,BlinkMacSystemFont,'Segoe UI',system-ui,sans-serif;border:1px solid rgba(148,163,184,0.28);box-shadow:0 4px 16px rgba(0,0,0,0.28);pointer-events:auto;max-width:min(360px,calc(100vw - 28px));}",
      ".dot{width:7px;height:7px;border-radius:999px;background:#3b82f6;flex-shrink:0;}",
      ".brand{font-weight:600;letter-spacing:-0.01em;flex-shrink:0;}",
      ".label{color:#cbd5e1;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;}",
      ".stop{appearance:none;border:1px solid rgba(248,113,113,0.4);background:rgba(239,68,68,0.18);color:#fecaca;font:600 11px/1 inherit;padding:4px 8px;border-radius:999px;cursor:pointer;flex-shrink:0;}",
      ".stop:hover{background:rgba(239,68,68,0.32);color:#ffffff;}",
      ".stop:focus-visible{outline:2px solid #60a5fa;outline-offset:1px;}",
    ].join("");

    const frame = document.createElement("div");
    frame.className = "frame";

    const pill = document.createElement("div");
    pill.className = "pill";
    pill.setAttribute("role", "status");
    pill.setAttribute("aria-live", "polite");

    const dot = document.createElement("span");
    dot.className = "dot";
    dot.setAttribute("aria-hidden", "true");

    const brand = document.createElement("span");
    brand.className = "brand";
    brand.textContent = "Ambly";

    const labelEl = document.createElement("span");
    labelEl.className = "label";
    labelEl.textContent = label;
    labelEl.hidden = label.length === 0;

    const stopBtn = document.createElement("button");
    stopBtn.className = "stop";
    stopBtn.type = "button";
    stopBtn.textContent = "Stop";
    stopBtn.setAttribute("aria-label", "Stop Ambly automation");
    stopBtn.addEventListener("click", (event) => {
      event.stopPropagation();
      event.preventDefault();
      sendPauseMessage();
      runIndicator({ active: false });
    });

    pill.append(dot, brand, labelEl, stopBtn);
    shadow.append(style, frame, pill);
    (document.documentElement ?? document.body)?.append(host);
    indicatorState = { host, labelEl };

    if (autoHideMs > 0) scheduleIndicatorAutoHide(autoHideMs);
    return { active: true };
  };

  const dispatch = (
    action: string,
    params?: Record<string, unknown>,
  ): Promise<unknown> | unknown => {
    if (
      action !== "indicator" &&
      action !== "annotate" &&
      typeof params?._indicatorLabel === "string"
    ) {
      runIndicator({
        active: true,
        label: params._indicatorLabel,
        autoHideMs: INDICATOR_AUTOHIDE_MS,
      });
    }

    switch (action) {
      case "snapshot":
        return runSnapshot(params);
      case "find":
        return runFind(params);
      case "readText":
        return runReadText(params);
      case "resolveRef":
        return runResolveRef(params);
      case "focus":
        return runFocus(params);
      case "fill":
        return runFill(params);
      case "selectOption":
        return runSelectOption(params);
      case "scroll":
        return runScroll(params);
      case "waitFor":
        return runWaitFor(params);
      case "annotate":
        return runAnnotate(params);
      case "indicator":
        return runIndicator(params);
      default:
        throw new Error(`Unknown pageAgent action: ${action}`);
    }
  };

  const agent: AmblyPageAgent = { dispatch };
  globalTarget.__amblyPageAgent = agent;
  if (globalTarget.window && globalTarget.window !== globalTarget) {
    globalTarget.window.__amblyPageAgent = agent;
  }
})();
