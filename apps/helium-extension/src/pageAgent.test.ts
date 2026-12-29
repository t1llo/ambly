import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

interface PageAgentHandle {
  dispatch(action: string, params?: Record<string, unknown>): Promise<unknown> | unknown;
}

type EventHandler = (event: FakeEvent) => void;

class FakeEvent {
  readonly type: string;
  readonly bubbles: boolean;
  readonly composed: boolean;
  target: FakeNode | null = null;
  currentTarget: FakeNode | null = null;
  defaultPrevented = false;
  propagationStopped = false;

  constructor(type: string, init?: { bubbles?: boolean; composed?: boolean }) {
    this.type = type;
    this.bubbles = init?.bubbles ?? false;
    this.composed = init?.composed ?? false;
  }

  preventDefault(): void {
    this.defaultPrevented = true;
  }

  stopPropagation(): void {
    this.propagationStopped = true;
  }
}

class FakeInputEvent extends FakeEvent {
  readonly inputType: string;
  readonly data: string | null;

  constructor(
    type: string,
    init?: { bubbles?: boolean; composed?: boolean; inputType?: string; data?: string | null },
  ) {
    super(type, init);
    this.inputType = init?.inputType ?? "";
    this.data = init?.data ?? null;
  }
}

const activeObservers = new Set<FakeMutationObserver>();
const shadowByHost = new WeakMap<FakeElement, FakeShadowRoot>();
const inputValueSlots = new WeakMap<FakeHTMLInputElement, string>();
const inputCheckedSlots = new WeakMap<FakeHTMLInputElement, boolean>();
const textAreaValueSlots = new WeakMap<FakeHTMLTextAreaElement, string>();
const selectValueSlots = new WeakMap<FakeHTMLSelectElement, string>();

const notifyMutations = () => {
  if (activeObservers.size === 0) return;
  queueMicrotask(() => {
    for (const observer of Array.from(activeObservers)) {
      observer.trigger();
    }
  });
};

class FakeMutationObserver {
  readonly #callback: () => void;
  #observing = false;

  constructor(callback: () => void) {
    this.#callback = callback;
  }

  observe(): void {
    this.#observing = true;
    activeObservers.add(this);
  }

  disconnect(): void {
    this.#observing = false;
    activeObservers.delete(this);
  }

  trigger(): void {
    if (this.#observing) this.#callback();
  }
}

class FakeStyle {
  display = "";
  visibility = "";
  overflow = "";
  overflowX = "";
  overflowY = "";
  left = "";
  top = "";
  width = "";
  height = "";
  maxWidth = "";
  maxHeight = "";
  pointerEvents = "";
  webkitTextSecurity = "";
  #cssText = "";

  getPropertyValue(prop: string): string {
    const key = prop.trim().toLowerCase();
    if (key === "-webkit-text-security") return this.webkitTextSecurity;
    if (key === "display") return this.display;
    if (key === "visibility") return this.visibility;
    return "";
  }

  get cssText(): string {
    return this.#cssText;
  }

  set cssText(value: string) {
    this.#cssText = value;
    for (const part of value.split(";")) {
      const colon = part.indexOf(":");
      if (colon < 0) continue;
      const key = part.slice(0, colon).trim().toLowerCase();
      const val = part.slice(colon + 1).trim();
      if (key === "display") this.display = val;
      else if (key === "visibility") this.visibility = val;
      else if (key === "overflow") this.overflow = val;
      else if (key === "overflow-x") this.overflowX = val;
      else if (key === "overflow-y") this.overflowY = val;
      else if (key === "width") this.width = val;
      else if (key === "height") this.height = val;
      else if (key === "max-width") this.maxWidth = val;
      else if (key === "max-height") this.maxHeight = val;
      else if (key === "pointer-events") this.pointerEvents = val;
      else if (key === "-webkit-text-security") this.webkitTextSecurity = val;
    }
  }
}

class FakeNode {
  readonly nodeType: number;
  parentNode: FakeNode | null = null;
  previousSibling: FakeNode | null = null;
  nextSibling: FakeNode | null = null;
  readonly childNodes: FakeNode[] = [];
  ownerDocument: FakeDocument;
  nodeValue: string | null = null;

  constructor(nodeType: number, ownerDocument: FakeDocument) {
    this.nodeType = nodeType;
    this.ownerDocument = ownerDocument;
  }

  get isConnected(): boolean {
    let cur: FakeNode | null = this;
    while (cur) {
      if (cur === this.ownerDocument) return true;
      if (cur.parentNode) {
        cur = cur.parentNode;
      } else if (cur instanceof FakeShadowRoot) {
        cur = cur.host;
      } else {
        return false;
      }
    }
    return false;
  }

  get firstChild(): FakeNode | null {
    return this.childNodes[0] ?? null;
  }

  getRootNode(): FakeNode {
    let cur: FakeNode = this;
    while (cur.parentNode) cur = cur.parentNode;
    return cur;
  }

  appendChild<T extends FakeNode>(child: T): T {
    if (child.parentNode) child.parentNode.removeChild(child);
    const last = this.childNodes[this.childNodes.length - 1] ?? null;
    child.parentNode = this;
    child.previousSibling = last;
    child.nextSibling = null;
    if (last) last.nextSibling = child;
    this.childNodes.push(child);
    notifyMutations();
    return child;
  }

  append(...nodes: Array<FakeNode | string>): void {
    for (const node of nodes) {
      if (typeof node === "string") {
        this.appendChild(this.ownerDocument.createTextNode(node));
      } else {
        this.appendChild(node);
      }
    }
  }

  removeChild<T extends FakeNode>(child: T): T {
    const idx = this.childNodes.indexOf(child);
    if (idx >= 0) {
      const prev = child.previousSibling;
      const next = child.nextSibling;
      if (prev) prev.nextSibling = next;
      if (next) next.previousSibling = prev;
      child.previousSibling = null;
      child.nextSibling = null;
      this.childNodes.splice(idx, 1);
      child.parentNode = null;
      notifyMutations();
    }
    return child;
  }

  remove(): void {
    this.parentNode?.removeChild(this);
  }

  contains(other: FakeNode | null): boolean {
    let cur = other;
    while (cur) {
      if (cur === this) return true;
      cur = cur.parentNode;
    }
    return false;
  }

  get textContent(): string {
    if (this.nodeType === 3) return this.nodeValue ?? "";
    return this.childNodes.map((child) => child.textContent).join("");
  }

  set textContent(value: string) {
    for (const child of this.childNodes) {
      child.parentNode = null;
      child.previousSibling = null;
      child.nextSibling = null;
    }
    this.childNodes.length = 0;
    if (value.length > 0) {
      this.appendChild(this.ownerDocument.createTextNode(value));
    } else {
      notifyMutations();
    }
  }
}

class FakeText extends FakeNode {
  constructor(text: string, ownerDocument: FakeDocument) {
    super(3, ownerDocument);
    this.nodeValue = text;
  }
}

const unescapeCss = (value: string): string => value.replace(/\\(.)/g, "$1");

const matchesSimpleSelector = (el: FakeElement, simple: string): boolean => {
  if (simple === "*") return true;
  let rest = simple.trim();
  if (!rest) return false;

  const tagMatch = /^([a-zA-Z][a-zA-Z0-9-]*)/.exec(rest);
  if (tagMatch?.[1]) {
    if (el.tagName.toLowerCase() !== tagMatch[1].toLowerCase()) return false;
    rest = rest.slice(tagMatch[0].length);
  }

  while (rest.length > 0) {
    if (rest.startsWith("#")) {
      const idMatch = /^#((?:\\.|[a-zA-Z0-9_-])+)/.exec(rest);
      if (!idMatch?.[1]) return false;
      if (el.id !== unescapeCss(idMatch[1])) return false;
      rest = rest.slice(idMatch[0].length);
      continue;
    }
    if (rest.startsWith(".")) {
      const clsMatch = /^\.((?:\\.|[a-zA-Z0-9_-])+)/.exec(rest);
      if (!clsMatch?.[1]) return false;
      const targetClass = unescapeCss(clsMatch[1]);
      const classes = (el.getAttribute("class") ?? "").split(/\s+/).filter(Boolean);
      if (!classes.includes(targetClass)) return false;
      rest = rest.slice(clsMatch[0].length);
      continue;
    }
    if (rest.startsWith("[")) {
      const attrMatch = /^\[([a-zA-Z0-9_-]+)(?:=(?:"([^"]*)"|'([^']*)'|([^\]]*)))?\]/.exec(rest);
      if (!attrMatch?.[1]) return false;
      const attrName = attrMatch[1];
      const expected = attrMatch[2] ?? attrMatch[3] ?? attrMatch[4];
      if (!el.hasAttribute(attrName)) return false;
      if (expected !== undefined && el.getAttribute(attrName) !== unescapeCss(expected)) {
        return false;
      }
      rest = rest.slice(attrMatch[0].length);
      continue;
    }
    if (rest.startsWith(":nth-of-type(")) {
      const nthMatch = /^:nth-of-type\((\d+)\)/.exec(rest);
      if (!nthMatch?.[1]) return false;
      const expectedIndex = Number(nthMatch[1]);
      let index = 1;
      let prev = el.previousElementSibling;
      while (prev) {
        if (prev.tagName === el.tagName) index++;
        prev = prev.previousElementSibling;
      }
      if (index !== expectedIndex) return false;
      rest = rest.slice(nthMatch[0].length);
      continue;
    }
    return false;
  }
  return true;
};

const matchesSingleSelector = (el: FakeElement, selector: string): boolean => {
  const tokens = selector
    .trim()
    .replace(/\s*>\s*/g, " > ")
    .split(/\s+/)
    .filter(Boolean);
  if (tokens.length === 0) return false;

  const matchFrom = (current: FakeElement, idx: number): boolean => {
    const part = tokens[idx];
    if (!part || !matchesSimpleSelector(current, part)) return false;
    if (idx === 0) return true;
    const prevToken = tokens[idx - 1];
    if (prevToken === ">") {
      return current.parentElement !== null && matchFrom(current.parentElement, idx - 2);
    }
    let ancestor = current.parentElement;
    while (ancestor) {
      if (matchFrom(ancestor, idx - 1)) return true;
      ancestor = ancestor.parentElement;
    }
    return false;
  };

  return matchFrom(el, tokens.length - 1);
};

const matchesSelectorList = (el: FakeElement, selector: string): boolean => {
  if (/[^a-zA-Z0-9_\-#.[\]="':(),\s>*\\/-]/.test(selector) || selector.trim() === "") {
    throw new SyntaxError(`Invalid selector: ${selector}`);
  }
  return selector.split(",").some((part) => matchesSingleSelector(el, part));
};

const queryAllIn = (root: FakeNode, selector: string): FakeElement[] => {
  const results: FakeElement[] = [];
  const visit = (node: FakeNode): void => {
    for (const child of node.childNodes) {
      if (child instanceof FakeElement) {
        if (matchesSelectorList(child, selector)) results.push(child);
        visit(child);
      }
    }
  };
  visit(root);
  return results;
};

class FakeShadowRoot extends FakeNode {
  readonly host: FakeElement;
  readonly mode: "open" | "closed";
  activeElement: FakeElement | null = null;
  customElementFromPoint: ((x: number, y: number) => FakeElement | null) | null = null;

  constructor(host: FakeElement, mode: "open" | "closed") {
    super(11, host.ownerDocument);
    this.host = host;
    this.mode = mode;
  }

  get children(): FakeElement[] {
    return this.childNodes.filter((n): n is FakeElement => n instanceof FakeElement);
  }

  get firstElementChild(): FakeElement | null {
    for (const child of this.childNodes) {
      if (child instanceof FakeElement) return child;
    }
    return null;
  }

  querySelector(selector: string): FakeElement | null {
    return queryAllIn(this, selector)[0] ?? null;
  }

  querySelectorAll(selector: string): FakeElement[] {
    return queryAllIn(this, selector);
  }

  getElementsByTagName(tag: string): FakeElement[] {
    const upper = tag.toUpperCase();
    const out: FakeElement[] = [];
    const visit = (node: FakeNode): void => {
      for (const child of node.childNodes) {
        if (child instanceof FakeElement) {
          if (upper === "*" || child.tagName === upper) out.push(child);
          visit(child);
        }
      }
    };
    visit(this);
    return out;
  }

  elementFromPoint(x: number, y: number): FakeElement | null {
    return this.customElementFromPoint ? this.customElementFromPoint(x, y) : null;
  }
}

class FakeElement extends FakeNode {
  readonly tagName: string;
  readonly attributes = new Map<string, string>();
  readonly style = new FakeStyle();
  readonly listeners = new Map<string, EventHandler[]>();
  shadowRoot: FakeShadowRoot | null = null;
  customRect: { left: number; top: number; width: number; height: number } | null = null;
  scrollLeft = 0;
  scrollTop = 0;
  scrollWidth = 400;
  scrollHeight = 1200;
  clientWidth = 400;
  clientHeight = 300;
  scrolledIntoViewCount = 0;
  disabled = false;
  required = false;
  readOnly = false;
  isContentEditable = false;

  constructor(tagName: string, ownerDocument: FakeDocument) {
    super(1, ownerDocument);
    this.tagName = tagName.toUpperCase();
  }

  get id(): string {
    return this.attributes.get("id") ?? "";
  }

  set id(value: string) {
    this.setAttribute("id", value);
  }

  get className(): string {
    return this.attributes.get("class") ?? "";
  }

  set className(value: string) {
    this.setAttribute("class", value);
  }

  get hidden(): boolean {
    return this.hasAttribute("hidden");
  }

  set hidden(value: boolean) {
    if (value) this.setAttribute("hidden", "");
    else this.removeAttribute("hidden");
  }

  get children(): FakeElement[] {
    return this.childNodes.filter((n): n is FakeElement => n instanceof FakeElement);
  }

  get firstElementChild(): FakeElement | null {
    for (const child of this.childNodes) {
      if (child instanceof FakeElement) return child;
    }
    return null;
  }

  get childElementCount(): number {
    return this.children.length;
  }

  get parentElement(): FakeElement | null {
    return this.parentNode instanceof FakeElement ? this.parentNode : null;
  }

  get previousElementSibling(): FakeElement | null {
    let cur = this.previousSibling;
    while (cur) {
      if (cur instanceof FakeElement) return cur;
      cur = cur.previousSibling;
    }
    return null;
  }

  get nextElementSibling(): FakeElement | null {
    let cur = this.nextSibling;
    while (cur) {
      if (cur instanceof FakeElement) return cur;
      cur = cur.nextSibling;
    }
    return null;
  }

  getAttribute(name: string): string | null {
    return this.attributes.get(name.toLowerCase()) ?? null;
  }

  setAttribute(name: string, value: string): void {
    const key = name.toLowerCase();
    this.attributes.set(key, String(value));
    if (key === "style") this.style.cssText = value;
    if (key === "disabled") this.disabled = true;
    if (key === "required") this.required = true;
    if (key === "readonly") this.readOnly = true;
    if (key === "contenteditable") this.isContentEditable = value.toLowerCase() !== "false";
    notifyMutations();
  }

  removeAttribute(name: string): void {
    const key = name.toLowerCase();
    this.attributes.delete(key);
    if (key === "disabled") this.disabled = false;
    if (key === "required") this.required = false;
    if (key === "readonly") this.readOnly = false;
    if (key === "contenteditable") this.isContentEditable = false;
    notifyMutations();
  }

  hasAttribute(name: string): boolean {
    return this.attributes.has(name.toLowerCase());
  }

  attachShadow(init: { mode: "open" | "closed" }): FakeShadowRoot {
    const root = new FakeShadowRoot(this, init.mode);
    shadowByHost.set(this, root);
    if (init.mode === "open") this.shadowRoot = root;
    return root;
  }

  matches(selector: string): boolean {
    return matchesSelectorList(this, selector);
  }

  closest(selector: string): FakeElement | null {
    let cur: FakeElement | null = this;
    while (cur) {
      if (cur.matches(selector)) return cur;
      cur = cur.parentElement;
    }
    return null;
  }

  querySelector(selector: string): FakeElement | null {
    return queryAllIn(this, selector)[0] ?? null;
  }

  querySelectorAll(selector: string): FakeElement[] {
    return queryAllIn(this, selector);
  }

  getElementsByTagName(tag: string): FakeElement[] {
    const upper = tag.toUpperCase();
    const out: FakeElement[] = [];
    const visit = (node: FakeNode): void => {
      for (const child of node.childNodes) {
        if (child instanceof FakeElement) {
          if (upper === "*" || child.tagName === upper) out.push(child);
          visit(child);
        }
      }
    };
    visit(this);
    return out;
  }

  getBoundingClientRect(): {
    left: number;
    top: number;
    right: number;
    bottom: number;
    width: number;
    height: number;
    x: number;
    y: number;
  } {
    if (this.customRect) {
      const { left, top, width, height } = this.customRect;
      return {
        left,
        top,
        right: left + width,
        bottom: top + height,
        width,
        height,
        x: left,
        y: top,
      };
    }
    if (this.style.display === "none" || this.hidden) {
      return { left: 0, top: 0, right: 0, bottom: 0, width: 0, height: 0, x: 0, y: 0 };
    }
    const w = this.style.width === "0px" || this.style.width === "0" ? 0 : 120;
    const h = this.style.height === "0px" || this.style.height === "0" ? 0 : 32;
    return { left: 10, top: 20, right: 10 + w, bottom: 20 + h, width: w, height: h, x: 10, y: 20 };
  }

  scrollIntoView(): void {
    this.scrolledIntoViewCount++;
  }

  focus(): void {
    const root = this.getRootNode();
    if (root instanceof FakeDocument || root instanceof FakeShadowRoot) {
      root.activeElement = this;
    }
  }

  addEventListener(type: string, listener: EventHandler): void {
    const existing = this.listeners.get(type) ?? [];
    existing.push(listener);
    this.listeners.set(type, existing);
  }

  dispatchEvent(event: FakeEvent): boolean {
    event.target = this;
    let cur: FakeNode | null = this;
    while (cur) {
      if (cur instanceof FakeElement) {
        event.currentTarget = cur;
        for (const fn of cur.listeners.get(event.type) ?? []) {
          fn(event);
        }
        if (event.propagationStopped || !event.bubbles) break;
      }
      if (cur.parentNode) {
        cur = cur.parentNode;
      } else if (cur instanceof FakeShadowRoot && event.composed) {
        cur = cur.host;
      } else {
        break;
      }
    }
    return !event.defaultPrevented;
  }

  click(): void {
    this.dispatchEvent(new FakeEvent("click", { bubbles: true, composed: true }));
  }
}

class FakeHTMLFormElement extends FakeElement {
  requestSubmitCount = 0;
  submitCount = 0;

  constructor(ownerDocument: FakeDocument) {
    super("FORM", ownerDocument);
  }

  requestSubmit(): void {
    this.requestSubmitCount++;
  }

  submit(): void {
    this.submitCount++;
  }
}

class FakeHTMLInputElement extends FakeElement {
  constructor(ownerDocument: FakeDocument) {
    super("INPUT", ownerDocument);
    inputValueSlots.set(this, "");
    inputCheckedSlots.set(this, false);
  }

  get type(): string {
    return (this.getAttribute("type") ?? "text").toLowerCase();
  }

  set type(value: string) {
    this.setAttribute("type", value);
  }

  get value(): string {
    return inputValueSlots.get(this) ?? "";
  }

  set value(next: string) {
    inputValueSlots.set(this, String(next));
  }

  get checked(): boolean {
    return inputCheckedSlots.get(this) ?? false;
  }

  set checked(next: boolean) {
    inputCheckedSlots.set(this, Boolean(next));
  }

  get form(): FakeHTMLFormElement | null {
    const found = this.closest("form");
    return found instanceof FakeHTMLFormElement ? found : null;
  }
}

class FakeHTMLTextAreaElement extends FakeElement {
  constructor(ownerDocument: FakeDocument) {
    super("TEXTAREA", ownerDocument);
    textAreaValueSlots.set(this, "");
  }

  get value(): string {
    return textAreaValueSlots.get(this) ?? "";
  }

  set value(next: string) {
    textAreaValueSlots.set(this, String(next));
  }

  get form(): FakeHTMLFormElement | null {
    const found = this.closest("form");
    return found instanceof FakeHTMLFormElement ? found : null;
  }
}

class FakeHTMLOptionElement extends FakeElement {
  selected = false;

  constructor(ownerDocument: FakeDocument) {
    super("OPTION", ownerDocument);
  }

  get value(): string {
    return this.getAttribute("value") ?? this.textContent;
  }

  set value(next: string) {
    this.setAttribute("value", next);
  }

  get label(): string {
    return this.getAttribute("label") ?? this.textContent;
  }

  set label(next: string) {
    this.setAttribute("label", next);
  }

  get index(): number {
    const select = this.closest("select");
    if (!(select instanceof FakeHTMLSelectElement)) return -1;
    return select.options.indexOf(this);
  }
}

class FakeHTMLSelectElement extends FakeElement {
  selectedIndex = 0;

  constructor(ownerDocument: FakeDocument) {
    super("SELECT", ownerDocument);
    selectValueSlots.set(this, "");
  }

  get options(): FakeHTMLOptionElement[] {
    return this.querySelectorAll("option").filter(
      (el): el is FakeHTMLOptionElement => el instanceof FakeHTMLOptionElement,
    );
  }

  get value(): string {
    const current = selectValueSlots.get(this);
    if (current) return current;
    return this.options[this.selectedIndex]?.value ?? "";
  }

  set value(next: string) {
    selectValueSlots.set(this, String(next));
    const idx = this.options.findIndex((opt) => opt.value === next);
    if (idx >= 0) {
      this.selectedIndex = idx;
      for (let i = 0; i < this.options.length; i++) {
        const opt = this.options[i];
        if (opt) opt.selected = i === idx;
      }
    }
  }
}

class FakeHTMLIFrameElement extends FakeElement {
  crossOrigin = false;
  #contentDoc: FakeDocument | null = null;

  constructor(ownerDocument: FakeDocument) {
    super("IFRAME", ownerDocument);
  }

  setContentDocument(doc: FakeDocument): void {
    this.#contentDoc = doc;
    doc.defaultView.frameElement = this;
  }

  get contentDocument(): FakeDocument | null {
    if (this.crossOrigin) throw new Error("SecurityError: blocked cross-origin frame");
    return this.#contentDoc;
  }
}

class FakeWindow {
  innerWidth = 1280;
  innerHeight = 800;
  scrollX = 0;
  scrollY = 0;
  frameElement: FakeElement | null = null;
  readonly Event = FakeEvent;
  readonly InputEvent = FakeInputEvent;
  readonly HTMLInputElement = FakeHTMLInputElement;
  readonly HTMLTextAreaElement = FakeHTMLTextAreaElement;
  readonly HTMLSelectElement = FakeHTMLSelectElement;

  getComputedStyle(el: FakeElement): FakeStyle {
    return el.style;
  }

  scrollTo(x: number, y: number): void {
    this.scrollX = Math.max(0, x);
    this.scrollY = Math.max(0, y);
  }

  scrollBy(dx: number, dy: number): void {
    this.scrollX = Math.max(0, this.scrollX + dx);
    this.scrollY = Math.max(0, this.scrollY + dy);
  }
}

class FakeDocument extends FakeNode {
  readonly documentElement: FakeElement;
  readonly body: FakeElement;
  readonly defaultView = new FakeWindow();
  title = "Test Page";
  activeElement: FakeElement | null = null;
  hitTarget: ((x: number, y: number) => FakeElement | null) | null = null;

  constructor() {
    super(9, null as unknown as FakeDocument);
    this.ownerDocument = this;
    this.documentElement = new FakeElement("HTML", this);
    this.documentElement.scrollWidth = 1280;
    this.documentElement.scrollHeight = 2400;
    this.documentElement.clientWidth = 1280;
    this.documentElement.clientHeight = 800;
    this.body = new FakeElement("BODY", this);
    this.documentElement.appendChild(this.body);
    this.appendChild(this.documentElement);
  }

  createElement(tag: string): FakeElement {
    const lower = tag.toLowerCase();
    if (lower === "input") return new FakeHTMLInputElement(this);
    if (lower === "textarea") return new FakeHTMLTextAreaElement(this);
    if (lower === "select") return new FakeHTMLSelectElement(this);
    if (lower === "option") return new FakeHTMLOptionElement(this);
    if (lower === "form") return new FakeHTMLFormElement(this);
    if (lower === "iframe") return new FakeHTMLIFrameElement(this);
    return new FakeElement(lower, this);
  }

  createTextNode(text: string): FakeText {
    return new FakeText(text, this);
  }

  getElementById(id: string): FakeElement | null {
    return this.querySelector(`#${id}`);
  }

  querySelector(selector: string): FakeElement | null {
    return queryAllIn(this, selector)[0] ?? null;
  }

  querySelectorAll(selector: string): FakeElement[] {
    return queryAllIn(this, selector);
  }

  getElementsByTagName(tag: string): FakeElement[] {
    const upper = tag.toUpperCase();
    const out: FakeElement[] = [];
    const visit = (node: FakeNode): void => {
      for (const child of node.childNodes) {
        if (child instanceof FakeElement) {
          if (upper === "*" || child.tagName === upper) out.push(child);
          visit(child);
        }
      }
    };
    visit(this);
    return out;
  }

  elementFromPoint(x: number, y: number): FakeElement | null {
    return this.hitTarget ? this.hitTarget(x, y) : null;
  }
}

interface InstalledDom {
  readonly doc: FakeDocument;
  readonly win: FakeWindow;
  readonly sentMessages: unknown[];
  readonly cleanup: () => void;
}

const installDomGlobals = (): InstalledDom => {
  const doc = new FakeDocument();
  const win = doc.defaultView;
  const sentMessages: unknown[] = [];

  const keys = [
    "document",
    "window",
    "location",
    "getComputedStyle",
    "Event",
    "InputEvent",
    "MutationObserver",
    "HTMLInputElement",
    "HTMLTextAreaElement",
    "HTMLSelectElement",
    "chrome",
  ] as const;

  const saved = new Map<string, PropertyDescriptor | undefined>();
  for (const key of keys) {
    saved.set(key, Object.getOwnPropertyDescriptor(globalThis, key));
  }

  const assignGlobal = (key: string, value: unknown) => {
    Object.defineProperty(globalThis, key, { value, configurable: true, writable: true });
  };

  assignGlobal("document", doc);
  assignGlobal("window", win);
  assignGlobal("location", { href: "https://example.com/settings", origin: "https://example.com" });
  assignGlobal("getComputedStyle", (el: FakeElement) => win.getComputedStyle(el));
  assignGlobal("Event", FakeEvent);
  assignGlobal("InputEvent", FakeInputEvent);
  assignGlobal("MutationObserver", FakeMutationObserver);
  assignGlobal("HTMLInputElement", FakeHTMLInputElement);
  assignGlobal("HTMLTextAreaElement", FakeHTMLTextAreaElement);
  assignGlobal("HTMLSelectElement", FakeHTMLSelectElement);
  assignGlobal("chrome", {
    runtime: {
      sendMessage: (msg: unknown) => {
        sentMessages.push(msg);
        return Promise.resolve({ ok: true });
      },
    },
  });

  return {
    doc,
    win,
    sentMessages,
    cleanup: () => {
      activeObservers.clear();
      for (const [key, desc] of saved.entries()) {
        if (desc) Object.defineProperty(globalThis, key, desc);
        else Reflect.deleteProperty(globalThis, key);
      }
    },
  };
};

let dom: InstalledDom;
let agent: PageAgentHandle;

beforeEach(async () => {
  dom = installDomGlobals();
  await import("./pageAgent.ts");
  const installed = Reflect.get(globalThis, "__amblyPageAgent") as PageAgentHandle | undefined;
  if (!installed) throw new Error("pageAgent did not install __amblyPageAgent");
  agent = installed;
});

afterEach(() => {
  agent.dispatch("annotate", { show: false });
  agent.dispatch("indicator", { active: false });
  dom.cleanup();
});

const el = (
  doc: FakeDocument,
  tag: string,
  attrs?: Record<string, string>,
  children?: Array<FakeNode | string>,
): FakeElement => {
  const node = doc.createElement(tag);
  if (attrs) {
    for (const [k, v] of Object.entries(attrs)) node.setAttribute(k, v);
  }
  if (children) node.append(...children);
  return node;
};

describe("pageAgent", () => {
  it("formats compact and interactive snapshots, collapses wrappers, and reuses stable refs", () => {
    const { doc } = dom;
    const h1 = el(doc, "h1", {}, ["Settings"]);
    const emailLabel = el(doc, "label", { for: "email" }, ["Email"]);
    const email = el(doc, "input", {
      id: "email",
      type: "email",
      required: "",
    }) as FakeHTMLInputElement;
    email.value = "user@example.com";

    const hiddenBtn = el(doc, "button", { style: "display: none" }, ["Hidden"]);
    const zeroBtn = el(doc, "button", { style: "width: 0; height: 0" }, ["Zero"]);
    const ariaHidden = el(doc, "button", { "aria-hidden": "true" }, ["AriaHidden"]);
    const signIn = el(doc, "button", {}, ["Sign in"]);
    const docsLink = el(doc, "a", { href: "https://example.com/docs" }, ["Docs"]);
    const wrapped = el(doc, "div", {}, [el(doc, "div", {}, [signIn, docsLink])]);

    const contentsWrapper = el(doc, "div", { style: "display: contents; width: 0; height: 0" }, [
      el(doc, "button", {}, ["Inside contents"]),
    ]);

    doc.body.append(
      h1,
      emailLabel,
      email,
      hiddenBtn,
      zeroBtn,
      ariaHidden,
      wrapped,
      contentsWrapper,
    );

    const compact = agent.dispatch("snapshot", {
      mode: "compact",
      includeBounds: true,
      includeNodes: true,
    }) as {
      url: string;
      title: string;
      tree: string;
      nodes: Array<{ ref: string; role: string; name: string; tag: string }>;
      stats: { totalNodes: number; interactiveCount: number; truncated: boolean };
      hasClosedShadowOrCrossOriginIframe: boolean;
    };

    expect(compact.url).toBe("https://example.com/settings");
    expect(compact.title).toBe("Test Page");
    expect(compact.hasClosedShadowOrCrossOriginIframe).toBe(false);
    expect(compact.tree).toContain('- heading "Settings" [level=1]');
    expect(compact.tree).toMatch(
      /- textbox "Email" \[ref=e\d+\] \[required\] value="user@example\.com"/,
    );
    expect(compact.tree).toMatch(/^- button "Sign in" \[ref=e\d+\] @\(10,20,120,32\)$/m);
    expect(compact.tree).toMatch(/^- link "Docs" \[ref=e\d+\] href="\/docs"/m);
    expect(compact.tree).toContain("Inside contents");
    expect(compact.tree).not.toContain("Hidden");
    expect(compact.tree).not.toContain("Zero");
    expect(compact.tree).not.toContain("AriaHidden");

    const emailRef1 = compact.nodes.find((n) => n.name === "Email")?.ref;
    const signInRef1 = compact.nodes.find((n) => n.name === "Sign in")?.ref;
    expect(emailRef1).toBeDefined();
    expect(signInRef1).toBeDefined();

    const interactive = agent.dispatch("snapshot", {
      mode: "interactive",
      includeNodes: true,
    }) as {
      tree: string;
      nodes: Array<{ ref: string; name: string }>;
    };
    expect(interactive.tree).not.toContain("heading");
    expect(interactive.nodes.find((n) => n.name === "Email")?.ref).toBe(emailRef1);
    expect(interactive.nodes.find((n) => n.name === "Sign in")?.ref).toBe(signInRef1);

    const truncated = agent.dispatch("snapshot", { mode: "compact", maxChars: 95 }) as {
      tree: string;
      stats: { truncated: boolean };
    };
    expect(truncated.stats.truncated).toBe(true);
    expect(truncated.tree).toMatch(/\.\.\. \(truncated at 95 chars\)$/);
  });

  it("recovers refs via fallback after SPA re-mount", () => {
    const { doc } = dom;
    const original = el(doc, "button", { "data-testid": "save-btn" }, ["Save Changes"]);
    doc.body.append(original);

    const snap = agent.dispatch("snapshot", { mode: "interactive", includeNodes: true }) as {
      nodes: Array<{ ref: string; name: string }>;
    };
    const saveRef = snap.nodes[0]?.ref;
    expect(saveRef).toBeDefined();

    original.remove();
    const remounted = el(doc, "button", { "data-testid": "save-btn" }, ["Save Changes"]);
    remounted.customRect = { left: 40, top: 60, width: 100, height: 30 };
    doc.body.append(remounted);

    const resolved = agent.dispatch("resolveRef", { ref: saveRef }) as {
      found: boolean;
      ref: string;
      x: number;
      y: number;
      name: string;
    };
    expect(resolved).toMatchObject({
      found: true,
      ref: saveRef,
      x: 90,
      y: 75,
      name: "Save Changes",
    });
  });

  it("traverses open Shadow DOM and same-origin iframes while flagging cross-origin iframes", () => {
    const { doc } = dom;
    const shadowHost = el(doc, "div", { id: "widget" });
    const openShadow = shadowHost.attachShadow({ mode: "open" });
    openShadow.append(el(doc, "button", {}, ["Shadow Action"]));

    const sameOriginIframe = new FakeHTMLIFrameElement(doc);
    sameOriginIframe.customRect = { left: 100, top: 200, width: 400, height: 300 };
    const childDoc = new FakeDocument();
    const iframeBtn = el(childDoc, "button", {}, ["Frame Submit"]);
    iframeBtn.customRect = { left: 20, top: 30, width: 80, height: 24 };
    childDoc.body.append(iframeBtn);
    sameOriginIframe.setContentDocument(childDoc);

    const crossOriginIframe = new FakeHTMLIFrameElement(doc);
    crossOriginIframe.setAttribute("src", "https://other-origin.example/embed");
    crossOriginIframe.crossOrigin = true;

    doc.body.append(shadowHost, sameOriginIframe, crossOriginIframe);

    const snap = agent.dispatch("snapshot", { mode: "compact", includeNodes: true }) as {
      tree: string;
      nodes: Array<{ ref: string; name: string; rect: { x: number; y: number } }>;
      hasClosedShadowOrCrossOriginIframe: boolean;
    };

    expect(snap.hasClosedShadowOrCrossOriginIframe).toBe(true);
    expect(snap.tree).toContain('button "Shadow Action"');
    const frameNode = snap.nodes.find((n) => n.name === "Frame Submit");
    expect(frameNode?.ref).toMatch(/^f\d+e\d+$/);
    expect(frameNode?.rect).toMatchObject({ x: 120, y: 230 });
  });

  it("never leaks password input values in snapshot, find, or readText", () => {
    const { doc } = dom;
    const secret = "SuperSecret!98765";
    const emptyPw = el(doc, "input", {
      type: "password",
      "aria-label": "New Password",
    }) as FakeHTMLInputElement;
    const filledPw = el(doc, "input", {
      type: "password",
      "aria-label": "Current Password",
    }) as FakeHTMLInputElement;
    filledPw.value = secret;
    doc.body.append(emptyPw, filledPw);

    const snap = agent.dispatch("snapshot", { mode: "compact" }) as {
      tree: string;
      nodes: unknown[];
    };
    expect(snap.tree).toContain('"New Password"');
    expect(snap.tree).toContain("[password]");
    expect(snap.tree).toContain("[password, filled]");
    expect(JSON.stringify(snap)).not.toContain(secret);

    const oracleFind = agent.dispatch("find", { query: secret }) as { matches: unknown[] };
    expect(oracleFind.matches).toHaveLength(0);

    const pwFind = agent.dispatch("find", { query: "Current Password" }) as {
      matches: Array<{ text: string; state: Record<string, boolean> }>;
    };
    expect(pwFind.matches).toHaveLength(1);
    expect(pwFind.matches[0]?.text).toBe("");
    expect(pwFind.matches[0]?.state).toMatchObject({ password: true, filled: true });
    expect(JSON.stringify(pwFind)).not.toContain(secret);

    const textRes = agent.dispatch("readText") as { text: string };
    expect(textRes.text).not.toContain(secret);
  });

  it("finds elements by query, role, and CSS selector", () => {
    const { doc } = dom;
    const wrapper = el(doc, "div", { class: "card" }, [
      el(doc, "button", { class: "primary" }, ["Deploy Now"]),
      el(doc, "button", {}, ["Deploy Preview"]),
      el(doc, "a", { href: "/deploys" }, ["Deploy History"]),
    ]);
    doc.body.append(wrapper);

    const byQuery = agent.dispatch("find", { query: "Deploy Now" }) as {
      matches: Array<{ ref: string; role: string; name: string }>;
    };
    expect(byQuery.matches[0]).toMatchObject({ role: "button", name: "Deploy Now" });

    const byRole = agent.dispatch("find", { role: "link" }) as {
      matches: Array<{ role: string; name: string }>;
    };
    expect(byRole.matches).toHaveLength(1);
    expect(byRole.matches[0]).toMatchObject({ role: "link", name: "Deploy History" });

    const bySelector = agent.dispatch("find", { selector: "button.primary" }) as {
      matches: Array<{ name: string }>;
    };
    expect(bySelector.matches).toHaveLength(1);
    expect(bySelector.matches[0]?.name).toBe("Deploy Now");
  });

  it("extracts readable text preferring <main> and stripping script/style/overlays", () => {
    const { doc } = dom;
    const nav = el(doc, "nav", {}, ["Ignore Sidebar Nav"]);
    const main = el(doc, "main", {}, [
      el(doc, "h1", {}, ["Release Notes"]),
      el(doc, "script", {}, ["console.log('secret script')"]),
      el(doc, "style", {}, [".hidden { color: red; }"]),
      el(doc, "p", {}, [
        "Read the ",
        el(doc, "a", { href: "https://example.com/guide" }, ["guide"]),
        " today.",
      ]),
      el(doc, "ul", {}, [
        el(doc, "li", {}, ["Fast snapshots"]),
        el(doc, "li", {}, ["Safe masking"]),
      ]),
      el(doc, "div", { "data-ambly-overlay": "indicator" }, ["Ambly Stop"]),
    ]);
    doc.body.append(nav, main);

    const result = agent.dispatch("readText", { includeLinks: true }) as {
      text: string;
      truncated: boolean;
    };
    expect(result.truncated).toBe(false);
    expect(result.text).toContain("# Release Notes");
    expect(result.text).toContain("[guide](https://example.com/guide)");
    expect(result.text).toContain("- Fast snapshots");
    expect(result.text).not.toContain("Ignore Sidebar Nav");
    expect(result.text).not.toContain("secret script");
    expect(result.text).not.toContain("color: red");
    expect(result.text).not.toContain("Ambly Stop");
  });

  it("detects occlusion in resolveRef when another element blocks the target", () => {
    const { doc } = dom;
    const btn = el(doc, "button", { id: "pay" }, ["Pay Now"]);
    btn.customRect = { left: 100, top: 100, width: 120, height: 40 };
    const modal = el(doc, "div", { role: "dialog", "aria-label": "Cookie Banner" }, [
      "Accept cookies",
    ]);
    doc.body.append(btn, modal);

    doc.hitTarget = () => modal;
    const occluded = agent.dispatch("resolveRef", { selector: "#pay" }) as {
      found: boolean;
      x: number;
      y: number;
      occludedBy?: { tag: string; role: string; name: string };
    };
    expect(occluded.found).toBe(true);
    expect(occluded.x).toBe(160);
    expect(occluded.y).toBe(120);
    expect(occluded.occludedBy).toMatchObject({
      tag: "div",
      role: "dialog",
      name: "Cookie Banner",
    });

    doc.hitTarget = () => btn;
    const clear = agent.dispatch("resolveRef", { selector: "#pay" }) as {
      found: boolean;
      occludedBy?: unknown;
    };
    expect(clear.found).toBe(true);
    expect(clear.occludedBy).toBeUndefined();
  });

  it("fills controlled inputs via native prototype setter, fires input+change, and flags contentEditable for CDP", () => {
    const { doc } = dom;
    const form = doc.createElement("form") as FakeHTMLFormElement;
    const input = el(doc, "input", { id: "username", type: "text" }) as FakeHTMLInputElement;
    const textarea = el(doc, "textarea", { id: "bio" }) as FakeHTMLTextAreaElement;
    form.append(input, textarea);

    const editable = el(doc, "div", { id: "editor", contenteditable: "true" }, ["Hello"]);
    editable.customRect = { left: 50, top: 80, width: 200, height: 60 };
    doc.body.append(form, editable);

    // Shadow the instance `value` property like React's internal value tracker does.
    let instanceSetterCalled = false;
    Object.defineProperty(input, "value", {
      configurable: true,
      get() {
        return Object.getOwnPropertyDescriptor(FakeHTMLInputElement.prototype, "value")?.get?.call(
          this,
        );
      },
      set(val: string) {
        instanceSetterCalled = true;
        Object.getOwnPropertyDescriptor(FakeHTMLInputElement.prototype, "value")?.set?.call(
          this,
          val,
        );
      },
    });

    const inputEvents: string[] = [];
    input.addEventListener("input", () => inputEvents.push("input"));
    input.addEventListener("change", () => inputEvents.push("change"));

    const filledInput = agent.dispatch("fill", {
      selector: "#username",
      value: "ada",
      submit: true,
      pressEnter: true,
    }) as { filled: boolean; tag: string; type: string; needsEnterKey: boolean };

    expect(filledInput).toEqual({
      filled: true,
      tag: "input",
      type: "text",
      needsEnterKey: true,
    });
    expect(input.value).toBe("ada");
    expect(instanceSetterCalled).toBe(false);
    expect(inputEvents).toEqual(["input", "change"]);
    expect(form.requestSubmitCount).toBe(1);

    const taEvents: string[] = [];
    textarea.addEventListener("input", () => taEvents.push("input"));
    textarea.addEventListener("change", () => taEvents.push("change"));
    agent.dispatch("fill", { selector: "#bio", value: "Engineer" });
    expect(textarea.value).toBe("Engineer");
    expect(taEvents).toEqual(["input", "change"]);

    const cdpFill = agent.dispatch("fill", { selector: "#editor", value: "Rich text" }) as {
      needsCdpInput: boolean;
      x: number;
      y: number;
      clear: boolean;
      isContentEditable: boolean;
    };
    expect(cdpFill).toEqual({
      needsCdpInput: true,
      x: 150,
      y: 110,
      clear: true,
      isContentEditable: true,
    });
  });

  it("selects options by value, label, and index on native <select> and ARIA listbox", () => {
    const { doc } = dom;
    const select = doc.createElement("select") as FakeHTMLSelectElement;
    select.id = "plan";
    select.append(
      el(doc, "option", { value: "free" }, ["Free Tier"]),
      el(doc, "option", { value: "pro" }, ["Pro Plan"]),
      el(doc, "option", { value: "team" }, ["Team Plan"]),
    );
    const changes: string[] = [];
    select.addEventListener("input", () => changes.push(`input:${select.value}`));
    select.addEventListener("change", () => changes.push(`change:${select.value}`));
    doc.body.append(select);

    expect(agent.dispatch("selectOption", { selector: "#plan", value: "pro" })).toMatchObject({
      selected: true,
      value: "pro",
      label: "Pro Plan",
      index: 1,
    });
    expect(agent.dispatch("selectOption", { selector: "#plan", label: "Team Plan" })).toMatchObject(
      {
        selected: true,
        value: "team",
        index: 2,
      },
    );
    expect(agent.dispatch("selectOption", { selector: "#plan", index: 0 })).toMatchObject({
      selected: true,
      value: "free",
      index: 0,
    });
    expect(changes).toEqual([
      "input:pro",
      "change:pro",
      "input:team",
      "change:team",
      "input:free",
      "change:free",
    ]);

    const listbox = el(doc, "div", { id: "custom-list", role: "listbox" });
    const optA = el(doc, "div", { role: "option", "data-value": "alpha" }, ["Alpha"]);
    const optB = el(doc, "div", { role: "option", "data-value": "beta" }, ["Beta"]);
    let clickedBeta = false;
    optB.addEventListener("click", () => {
      clickedBeta = true;
    });
    listbox.append(optA, optB);
    doc.body.append(listbox);

    expect(
      agent.dispatch("selectOption", { selector: "#custom-list", label: "Beta" }),
    ).toMatchObject({
      selected: true,
      value: "beta",
      label: "Beta",
      index: 1,
    });
    expect(clickedBeta).toBe(true);
  });

  it("scrolls window and awaits DOM mutations with waitFor", async () => {
    const { doc } = dom;
    const scrolled = agent.dispatch("scroll", { direction: "down", amount: 300 }) as {
      scrollX: number;
      scrollY: number;
      maxScrollY: number;
    };
    expect(scrolled).toMatchObject({ scrollX: 0, scrollY: 300, maxScrollY: 1600 });

    const waiting = agent.dispatch("waitFor", { text: "Loaded!", timeoutMs: 2000 }) as Promise<{
      matched: boolean;
    }>;
    queueMicrotask(() => {
      doc.body.append(el(doc, "p", {}, ["Loaded!"]));
    });
    expect(await waiting).toMatchObject({ matched: true });
  });

  it("mounts and unmounts Set-of-Mark annotate overlay leaving zero DOM residue", () => {
    const { doc } = dom;
    doc.body.append(el(doc, "button", {}, ["First"]), el(doc, "button", {}, ["Second"]));
    agent.dispatch("snapshot", { mode: "interactive" });

    const shown = agent.dispatch("annotate", { show: true }) as { shown: boolean; count: number };
    expect(shown).toEqual({ shown: true, count: 2 });

    const host = doc.querySelector('[data-ambly-overlay="marks"]');
    expect(host).not.toBeNull();
    expect(host?.shadowRoot).toBeNull();
    const closedShadow = host ? shadowByHost.get(host) : undefined;
    expect(closedShadow?.querySelectorAll(".ambly-mark")).toHaveLength(2);

    const hidden = agent.dispatch("annotate", { show: false }) as { shown: boolean; count: number };
    expect(hidden).toEqual({ shown: false, count: 0 });
    expect(doc.querySelector('[data-ambly-overlay="marks"]')).toBeNull();
  });

  it("mounts active indicator, handles Stop button pause message, and cleans up cleanly", () => {
    const { doc, sentMessages } = dom;

    expect(agent.dispatch("indicator", { active: true, label: "Clicking Submit..." })).toEqual({
      active: true,
    });
    const host = doc.querySelector('[data-ambly-overlay="indicator"]');
    expect(host).not.toBeNull();
    expect(host?.shadowRoot).toBeNull();
    const closedShadow = host ? shadowByHost.get(host) : undefined;
    expect(closedShadow?.querySelector(".brand")?.textContent).toBe("Ambly");
    expect(closedShadow?.querySelector(".label")?.textContent).toBe("Clicking Submit...");

    agent.dispatch("indicator", { active: true, label: "Typing email..." });
    expect(closedShadow?.querySelector(".label")?.textContent).toBe("Typing email...");
    expect(doc.querySelectorAll('[data-ambly-overlay="indicator"]')).toHaveLength(1);

    const stopBtn = closedShadow?.querySelector("button.stop");
    expect(stopBtn).not.toBeNull();
    stopBtn?.click();

    expect(sentMessages).toContainEqual({ type: "ambly:pause" });
    expect(doc.querySelector('[data-ambly-overlay="indicator"]')).toBeNull();

    agent.dispatch("indicator", { active: true });
    expect(doc.querySelector('[data-ambly-overlay="indicator"]')).not.toBeNull();
    agent.dispatch("indicator", { active: false });
    expect(doc.querySelector('[data-ambly-overlay="indicator"]')).toBeNull();
  });

  it("omits nodes by default and early-exits immediately on maxChars truncation", () => {
    const { doc } = dom;
    const buttons: FakeElement[] = [];
    for (let i = 0; i < 400; i++) {
      const btn = el(doc, "button", {}, [`Action Item ${i}`]);
      buttons.push(btn);
      doc.body.append(btn);
    }

    let lateRectCalls = 0;
    const lateBtn = buttons[350]!;
    const origGetRect = lateBtn.getBoundingClientRect.bind(lateBtn);
    lateBtn.getBoundingClientRect = () => {
      lateRectCalls++;
      return origGetRect();
    };

    const defaultSnap = agent.dispatch("snapshot", {
      mode: "interactive",
      maxChars: 180,
    }) as Record<string, unknown> & {
      tree: string;
      stats: { totalNodes: number; truncated: boolean };
    };

    expect("nodes" in defaultSnap).toBe(false);
    expect(defaultSnap.stats.truncated).toBe(true);
    expect(defaultSnap.stats.totalNodes).toBeLessThan(20);
    expect(lateRectCalls).toBe(0);
    expect(defaultSnap.tree).toContain("... (truncated at 180 chars)");
  });

  it("merges inline text, avoids duplicating interactive cell/heading text, skips SVG geometry, and sanitizes hrefs", () => {
    const { doc } = dom;
    const p = el(doc, "p", {}, [
      "Click ",
      el(doc, "b", {}, ["Save"]),
      " to ",
      el(doc, "i", {}, ["continue"]),
      " now.",
    ]);
    const h2 = el(doc, "h2", {}, [el(doc, "a", { href: "https://example.com/guide" }, ["Guide"])]);
    const table = el(doc, "table", {}, [
      el(doc, "tr", {}, [
        el(doc, "th", {}, [el(doc, "button", {}, ["Sort Name"])]),
        el(doc, "td", {}, [el(doc, "button", {}, ["Edit Row"])]),
      ]),
    ]);
    const customIcon = el(doc, "my-icon");
    const svg = el(doc, "svg", {}, [
      el(doc, "path", {}, ["ignored"]),
      el(doc, "g", {}, ["ignored"]),
    ]);
    const tokenLink = el(doc, "a", { href: "https://example.com/auth?token=abc123" }, [
      "Magic Link",
    ]);
    const trackingLink = el(
      doc,
      "a",
      { href: "https://example.com/post?utm_source=newsletter&utm_medium=email&utm_campaign=q4" },
      ["Read Post"],
    );
    const longExternalLink = el(
      doc,
      "a",
      { href: "https://cdn.other-site.example/assets/very/long/path/document.html" },
      ["External Doc"],
    );

    doc.body.append(p, h2, table, customIcon, svg, tokenLink, trackingLink, longExternalLink);

    const compact = agent.dispatch("snapshot", { mode: "compact" }) as {
      tree: string;
      hasClosedShadowOrCrossOriginIframe: boolean;
    };

    expect(compact.hasClosedShadowOrCrossOriginIframe).toBe(false);
    expect(compact.tree).toContain('- text "Click Save to continue now."');
    expect(compact.tree).not.toContain('- heading "Guide"');
    expect(compact.tree).toContain("- heading [level=2]");
    expect(compact.tree).not.toContain('- columnheader "Sort Name"');
    expect(compact.tree).not.toContain('- cell "Edit Row"');
    expect(compact.tree).not.toContain("ignored");
    expect(compact.tree).toContain('href="/auth?token=[redacted]"');
    expect(compact.tree).not.toContain("abc123");
    expect(compact.tree).toContain('href="/post"');
    expect(compact.tree).not.toContain("utm_source");

    const interactive = agent.dispatch("snapshot", { mode: "interactive" }) as { tree: string };
    expect(interactive.tree).toContain('link "External Doc"');
    expect(interactive.tree).not.toContain("cdn.other-site.example");
  });

  it("raises pruneDeadRefs watermark exponentially to avoid O(N^2) scans above 4,000 live refs", () => {
    const { doc } = dom;
    const firstBtn = el(doc, "button", {}, ["Btn 0"]);
    doc.body.append(firstBtn);
    for (let i = 1; i < 4_200; i++) {
      doc.body.append(el(doc, "button", {}, [`Btn ${i}`]));
    }

    let connectedChecks = 0;
    const connectedDesc = Object.getOwnPropertyDescriptor(FakeNode.prototype, "isConnected");
    Object.defineProperty(firstBtn, "isConnected", {
      configurable: true,
      get() {
        connectedChecks++;
        return connectedDesc?.get?.call(this) ?? false;
      },
    });

    const snap = agent.dispatch("snapshot", {
      mode: "interactive",
      maxChars: 1_000_000,
    }) as { stats: { interactiveCount: number } };

    expect(snap.stats.interactiveCount).toBe(4_200);
    // Prune runs at most once when crossing the 4,000 watermark, not on every element beyond 4,000.
    expect(connectedChecks).toBeLessThanOrEqual(2);
  });

  it("focuses an element via the focus action without firing a click event", () => {
    const { doc } = dom;
    const btn = el(doc, "button", { id: "hotkey-target" }, ["Command Trigger"]);
    let clicked = false;
    btn.addEventListener("click", () => {
      clicked = true;
    });
    doc.body.append(btn);

    const res = agent.dispatch("focus", { selector: "#hotkey-target" }) as {
      focused: boolean;
      tag: string;
      role: string;
      name: string;
    };

    expect(res).toEqual({
      focused: true,
      tag: "button",
      role: "button",
      name: "Command Trigger",
    });
    expect(doc.activeElement).toBe(btn);
    expect(btn.scrolledIntoViewCount).toBe(1);
    expect(clicked).toBe(false);
  });

  it("waits asynchronously for portal [role=option] elements in ARIA combobox selectOption", async () => {
    const { doc } = dom;
    const combo = el(doc, "button", { id: "fruit-combo", role: "combobox" }, ["Choose fruit"]);
    let selectedMango = false;
    combo.addEventListener("click", () => {
      setTimeout(() => {
        const portal = el(doc, "div", { role: "listbox" });
        const apple = el(doc, "div", { role: "option", "data-value": "apple" }, ["Apple"]);
        const mango = el(doc, "div", { role: "option", "data-value": "mango" }, ["Mango"]);
        mango.addEventListener("click", () => {
          selectedMango = true;
        });
        portal.append(apple, mango);
        doc.body.append(portal);
      }, 15);
    });
    doc.body.append(combo);

    const result = await agent.dispatch("selectOption", {
      selector: "#fruit-combo",
      label: "Mango",
    });

    expect(result).toEqual({
      selected: true,
      value: "mango",
      label: "Mango",
      index: 1,
    });
    expect(selectedMango).toBe(true);
  });

  it("rejects SPA selectorHint fallback when accessible name mismatches and recovers moved target", () => {
    const { doc } = dom;
    const container = el(doc, "div", { id: "actions" });
    const cancelBtn = el(doc, "button", {}, ["Cancel"]);
    container.append(cancelBtn);
    doc.body.append(container);

    const snap = agent.dispatch("snapshot", { mode: "interactive", includeNodes: true }) as {
      nodes: Array<{ ref: string; name: string }>;
    };
    const cancelRef = snap.nodes[0]?.ref;
    expect(cancelRef).toBeDefined();

    // Replace at the same :nth-of-type(1) slot with a different destructive button.
    cancelBtn.remove();
    const deleteBtn = el(doc, "button", {}, ["Delete Account"]);
    container.append(deleteBtn);

    const rejected = agent.dispatch("resolveRef", { ref: cancelRef }) as { found: boolean };
    expect(rejected.found).toBe(false);

    // Re-mounting the real "Cancel" button at :nth-of-type(2) recovers it by role + name.
    const movedCancel = el(doc, "button", {}, ["Cancel"]);
    movedCancel.customRect = { left: 200, top: 80, width: 80, height: 30 };
    container.append(movedCancel);

    const recovered = agent.dispatch("resolveRef", { ref: cancelRef }) as {
      found: boolean;
      name: string;
      x: number;
      y: number;
    };
    expect(recovered).toMatchObject({ found: true, name: "Cancel", x: 240, y: 95 });
  });

  it("probes inset points for occlusion, scrolls ancestor iframes, and flags unsafeHref protocols", () => {
    const { doc } = dom;
    const btn = el(doc, "button", { id: "badge-btn" }, ["Notifications"]);
    btn.customRect = { left: 100, top: 100, width: 120, height: 40 };
    const badge = el(doc, "span", {}, ["3"]);
    doc.body.append(btn, badge);

    // Center (160, 120) is occluded by a decorative badge, while (130, 110) hits the button.
    doc.hitTarget = (x, y) => (x === 160 && y === 120 ? badge : btn);
    const resolved = agent.dispatch("resolveRef", { selector: "#badge-btn" }) as {
      found: boolean;
      x: number;
      y: number;
      occludedBy?: unknown;
    };
    expect(resolved.found).toBe(true);
    expect(resolved.occludedBy).toBeUndefined();
    expect(resolved.x).toBe(130);
    expect(resolved.y).toBe(110);

    // Ancestor same-origin iframe scrolls into view before coordinates are computed.
    const iframe = new FakeHTMLIFrameElement(doc);
    iframe.customRect = { left: 50, top: 70, width: 300, height: 200 };
    const childDoc = new FakeDocument();
    const innerBtn = el(childDoc, "button", { id: "inner-btn" }, ["Inside Frame"]);
    innerBtn.customRect = { left: 10, top: 20, width: 80, height: 20 };
    childDoc.body.append(innerBtn);
    iframe.setContentDocument(childDoc);
    doc.body.append(iframe);
    doc.hitTarget = null;

    const frameResolved = agent.dispatch("resolveRef", { selector: "#inner-btn" }) as {
      found: boolean;
      x: number;
      y: number;
    };
    expect(frameResolved).toMatchObject({ found: true, x: 100, y: 100 });
    expect(iframe.scrolledIntoViewCount).toBe(1);
    expect(innerBtn.scrolledIntoViewCount).toBe(1);

    // Non-http(s)/about:blank/# protocols are flagged via unsafeHref.
    const unsafeLink = el(doc, "a", { id: "vscode-link", href: "vscode://file/etc/passwd" }, [
      el(doc, "span", { id: "vscode-inner" }, ["Open in VS Code"]),
    ]);
    const safeLink = el(doc, "a", { id: "https-link", href: "https://example.com/ok" }, ["Safe"]);
    const hashLink = el(doc, "a", { id: "hash-link", href: "#top" }, ["Top"]);
    doc.body.append(unsafeLink, safeLink, hashLink);

    const unsafeRes = agent.dispatch("resolveRef", { selector: "#vscode-inner" }) as {
      unsafeHref?: string;
    };
    expect(unsafeRes.unsafeHref).toBe("vscode://file/etc/passwd");

    const safeRes = agent.dispatch("resolveRef", { selector: "#https-link" }) as {
      unsafeHref?: string;
    };
    expect(safeRes.unsafeHref).toBeUndefined();

    const hashRes = agent.dispatch("resolveRef", { selector: "#hash-link" }) as {
      unsafeHref?: string;
    };
    expect(hashRes.unsafeHref).toBeUndefined();
  });

  it("masks elements styled with -webkit-text-security as [password] without leaking values", () => {
    const { doc } = dom;
    const pinInput = el(doc, "input", {
      type: "text",
      "aria-label": "Security PIN",
      style: "-webkit-text-security: disc",
    }) as FakeHTMLInputElement;
    pinInput.value = "842910";

    const secretEditable = el(
      doc,
      "div",
      {
        contenteditable: "true",
        "aria-label": "Passphrase",
        style: "-webkit-text-security: circle",
      },
      ["MyVaultPassphrase"],
    );
    doc.body.append(pinInput, secretEditable);

    const snap = agent.dispatch("snapshot", { mode: "compact" }) as { tree: string };
    expect(snap.tree).toContain('"Security PIN"');
    expect(snap.tree).toContain("[password, filled]");
    expect(snap.tree).not.toContain("842910");
    expect(snap.tree).not.toContain("MyVaultPassphrase");

    const findPin = agent.dispatch("find", { query: "842910" }) as { matches: unknown[] };
    expect(findPin.matches).toHaveLength(0);

    const read = agent.dispatch("readText") as { text: string };
    expect(read.text).not.toContain("MyVaultPassphrase");
  });

  it("mounts and auto-hides the indicator inline when dispatch receives _indicatorLabel", () => {
    vi.useFakeTimers();
    try {
      const { doc } = dom;
      doc.body.append(el(doc, "button", {}, ["Go"]));

      agent.dispatch("snapshot", { mode: "interactive", _indicatorLabel: "Inspecting page…" });
      const host = doc.querySelector('[data-ambly-overlay="indicator"]');
      expect(host).not.toBeNull();
      const closedShadow = host ? shadowByHost.get(host) : undefined;
      expect(closedShadow?.querySelector(".label")?.textContent).toBe("Inspecting page…");

      agent.dispatch("find", { query: "Go", _indicatorLabel: "Locating button…" });
      expect(closedShadow?.querySelector(".label")?.textContent).toBe("Locating button…");
      expect(doc.querySelectorAll('[data-ambly-overlay="indicator"]')).toHaveLength(1);

      vi.advanceTimersByTime(4_000);
      expect(doc.querySelector('[data-ambly-overlay="indicator"]')).toBeNull();
    } finally {
      vi.useRealTimers();
    }
  });

  it("auto-populates refs in annotate({ show: true }) on a fresh DOM without prior snapshot", () => {
    const { doc } = dom;
    doc.body.append(
      el(doc, "button", {}, ["Primary Action"]),
      el(doc, "a", { href: "https://example.com/help" }, ["Help"]),
    );

    // Call annotate directly without calling snapshot() first.
    const shown = agent.dispatch("annotate", { show: true }) as { shown: boolean; count: number };
    expect(shown).toEqual({ shown: true, count: 2 });

    const host = doc.querySelector('[data-ambly-overlay="marks"]');
    expect(host).not.toBeNull();
    const closedShadow = host ? shadowByHost.get(host) : undefined;
    const marks = closedShadow?.querySelectorAll(".ambly-mark") ?? [];
    expect(marks).toHaveLength(2);
    expect(marks[0]?.getAttribute("data-ref")).toMatch(/^e\d+$/);
  });

  it("matches text inside same-origin iframes in waitFor({ text }) and readText while ignoring cross-origin iframes", async () => {
    const { doc } = dom;
    const sameOriginIframe = new FakeHTMLIFrameElement(doc);
    const childDoc = new FakeDocument();
    childDoc.body.append(el(childDoc, "p", {}, ["Initial Frame Text"]));
    sameOriginIframe.setContentDocument(childDoc);

    const crossOriginIframe = new FakeHTMLIFrameElement(doc);
    crossOriginIframe.setAttribute("src", "https://other.example/embed");
    crossOriginIframe.crossOrigin = true;

    doc.body.append(sameOriginIframe, crossOriginIframe);

    const immediate = agent.dispatch("waitFor", {
      text: "Initial Frame Text",
      timeoutMs: 1_000,
    }) as { matched: boolean };
    expect(immediate).toMatchObject({ matched: true });

    const read = agent.dispatch("readText") as { text: string };
    expect(read.text).toContain("Initial Frame Text");

    const waiting = agent.dispatch("waitFor", {
      text: "Async Frame Ready",
      timeoutMs: 2_000,
    }) as Promise<{ matched: boolean }>;
    queueMicrotask(() => {
      childDoc.body.append(el(childDoc, "span", {}, ["Async Frame Ready"]));
    });
    expect(await waiting).toMatchObject({ matched: true });
  });

  it("returns resolved http(s) linkHref in resolveRef for <a> and <area> elements", () => {
    const { doc } = dom;
    const externalLink = el(doc, "a", { id: "ext-link", href: "https://bank.example.com/vault" }, [
      el(doc, "span", { id: "ext-inner" }, ["Open Vault"]),
    ]);
    const relativeLink = el(doc, "a", { id: "rel-link", href: "/billing?token=secret123" }, [
      "Billing",
    ]);
    const areaLink = el(doc, "area", { id: "map-area", href: "//other.example/region" });
    const hashLink = el(doc, "a", { id: "anchor-link", href: "#section-2" }, ["Jump"]);
    const unsafeLink = el(doc, "a", { id: "js-link", href: "javascript:alert(1)" }, ["Bad"]);
    doc.body.append(externalLink, relativeLink, areaLink, hashLink, unsafeLink);

    const extRes = agent.dispatch("resolveRef", { selector: "#ext-inner" }) as {
      linkHref?: string;
      unsafeHref?: string;
    };
    expect(extRes.linkHref).toBe("https://bank.example.com/vault");
    expect(extRes.unsafeHref).toBeUndefined();

    const relRes = agent.dispatch("resolveRef", { selector: "#rel-link" }) as {
      linkHref?: string;
    };
    expect(relRes.linkHref).toBe("https://example.com/billing?token=[redacted]");

    const areaRes = agent.dispatch("resolveRef", { selector: "#map-area" }) as {
      linkHref?: string;
    };
    expect(areaRes.linkHref).toBe("https://other.example/region");

    const hashRes = agent.dispatch("resolveRef", { selector: "#anchor-link" }) as {
      linkHref?: string;
      unsafeHref?: string;
    };
    expect(hashRes.linkHref).toBeUndefined();
    expect(hashRes.unsafeHref).toBeUndefined();

    const unsafeRes = agent.dispatch("resolveRef", { selector: "#js-link" }) as {
      linkHref?: string;
      unsafeHref?: string;
    };
    expect(unsafeRes.linkHref).toBeUndefined();
    expect(unsafeRes.unsafeHref).toBe("javascript:alert(1)");
  });

  it("reports moved and center coordinates (x, y) in scroll for window and containers", () => {
    const { doc } = dom;

    // Window already at top: scrolling up does not move and reports viewport center.
    const noMove = agent.dispatch("scroll", { direction: "up", amount: 200 }) as {
      scrollX: number;
      scrollY: number;
      moved: boolean;
      x: number;
      y: number;
    };
    expect(noMove).toMatchObject({ scrollX: 0, scrollY: 0, moved: false, x: 640, y: 400 });

    // Scrolling down moves window and reports moved: true.
    const movedDown = agent.dispatch("scroll", { direction: "down", amount: 250 }) as {
      scrollY: number;
      moved: boolean;
      x: number;
      y: number;
    };
    expect(movedDown).toMatchObject({ scrollY: 250, moved: true, x: 640, y: 400 });

    // Container whose scrollTop clamps to 0 reports moved: false and container center.
    const canvas = el(doc, "div", { id: "canvas-viewport" });
    canvas.customRect = { left: 100, top: 80, width: 400, height: 300 };
    Object.defineProperty(canvas, "scrollTop", {
      configurable: true,
      get: () => 0,
      set() {
        // Clamp scrollTop to simulate non-scrollable canvas container.
      },
    });
    doc.body.append(canvas);

    const canvasScroll = agent.dispatch("scroll", {
      selector: "#canvas-viewport",
      direction: "down",
      amount: 300,
    }) as { moved: boolean; x: number; y: number };
    expect(canvasScroll).toMatchObject({ moved: false, x: 300, y: 230 });
  });

  it("redacts URL credentials and sensitive query/hash parameters in snapshot and readText", () => {
    const { doc } = dom;
    Object.defineProperty(globalThis, "location", {
      value: {
        href: "https://alice:hunter2@example.com/oauth/cb?code=authcode99&api_key=sk_live_123&x-amz-signature=aws999&tab=main#access_token=hashSecret",
        origin: "https://example.com",
      },
      configurable: true,
      writable: true,
    });
    const link = el(
      doc,
      "a",
      {
        href: "https://bob:pass@cdn.example.com/file?x-amz-credential=cred1&sig=sigval&page=2#secret=s1",
      },
      ["Download"],
    );
    const relLink = el(doc, "a", { href: "/reset?token=resetTok&pwd=myPassword" }, ["Reset"]);
    doc.body.append(el(doc, "main", {}, [link, relLink]));

    const snap = agent.dispatch("snapshot", { mode: "compact" }) as { url: string; tree: string };
    expect(snap.url).toBe(
      "https://example.com/oauth/cb?code=[redacted]&api_key=[redacted]&x-amz-signature=[redacted]&tab=main#access_token=[redacted]",
    );
    expect(snap.url).not.toContain("hunter2");
    expect(snap.url).not.toContain("authcode99");
    expect(snap.url).not.toContain("sk_live_123");
    expect(snap.url).not.toContain("aws999");
    expect(snap.url).not.toContain("hashSecret");

    const read = agent.dispatch("readText", { includeLinks: true }) as {
      url: string;
      text: string;
    };
    expect(read.url).toBe(snap.url);
    expect(read.text).toContain(
      "[Download](https://cdn.example.com/file?x-amz-credential=[redacted]&sig=[redacted]&page=2#secret=[redacted])",
    );
    expect(read.text).toContain(
      "[Reset](https://example.com/reset?token=[redacted]&pwd=[redacted])",
    );
    expect(read.text).not.toContain("bob:pass");
    expect(read.text).not.toContain("cred1");
    expect(read.text).not.toContain("sigval");
    expect(read.text).not.toContain("resetTok");
    expect(read.text).not.toContain("myPassword");
  });

  it("matches waitFor text and textGone inside open Shadow DOM roots", async () => {
    const { doc } = dom;
    const host = el(doc, "div", { id: "shadow-host" });
    const shadow = host.attachShadow({ mode: "open" });
    const statusNode = el(doc, "span", {}, ["Syncing profile"]);
    shadow.append(statusNode);
    doc.body.append(host);

    // Already present in Shadow DOM -> resolves immediately without being rejected by light-DOM textContent.
    const immediate = (await agent.dispatch("waitFor", {
      text: "Syncing profile",
      timeoutMs: 200,
    })) as { matched: boolean };
    expect(immediate.matched).toBe(true);

    // textGone must NOT falsely pass while text is still inside Shadow DOM.
    const waitGonePromise = agent.dispatch("waitFor", {
      textGone: "Syncing profile",
      timeoutMs: 500,
    }) as Promise<{ matched: boolean }>;

    setTimeout(() => {
      statusNode.remove();
      shadow.append(el(doc, "span", {}, ["Profile synced"]));
    }, 20);

    const goneResult = await waitGonePromise;
    expect(goneResult.matched).toBe(true);

    const appeared = (await agent.dispatch("waitFor", {
      text: "Profile synced",
      timeoutMs: 200,
    })) as { matched: boolean };
    expect(appeared.matched).toBe(true);
  });

  it("refreshes interactive refs on annotate so newly mounted modal controls get marks", () => {
    const { doc } = dom;
    const firstBtn = el(doc, "button", { id: "open-modal" }, ["Open Modal"]);
    firstBtn.customRect = { left: 20, top: 20, width: 100, height: 32 };
    doc.body.append(firstBtn);

    const snap = agent.dispatch("snapshot", { mode: "interactive", includeNodes: true }) as {
      nodes: Array<{ ref: string; name: string }>;
    };
    const firstRef = snap.nodes[0]?.ref;
    expect(firstRef).toMatch(/^e\d+$/);
    const nextRef = `e${Number(firstRef!.slice(1)) + 1}`;

    // Mount a modal button after the initial snapshot.
    const modalBtn = el(doc, "button", { id: "confirm-modal" }, ["Confirm"]);
    modalBtn.customRect = { left: 160, top: 120, width: 100, height: 32 };
    doc.body.append(modalBtn);

    const annotated = agent.dispatch("annotate", { show: true }) as {
      shown: boolean;
      count: number;
    };
    expect(annotated).toEqual({ shown: true, count: 2 });

    // Existing element kept its original ref id, and the new modal control now resolves too.
    expect(agent.dispatch("resolveRef", { ref: firstRef })).toMatchObject({
      found: true,
      name: "Open Modal",
    });
    expect(agent.dispatch("resolveRef", { ref: nextRef })).toMatchObject({
      found: true,
      name: "Confirm",
    });
  });
});
