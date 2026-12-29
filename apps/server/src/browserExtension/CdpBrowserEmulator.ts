import type { BrowserExtensionTab } from "@t3tools/contracts/browserExtension";
import {
  isAllowedChildTargetType,
  isAllowedNavigationUrl,
  isBlockedCdpEvent,
  isDeniedCdpSessionCommand,
  isMutatingCdpCommand,
} from "@t3tools/contracts/browserExtensionCdp";
import * as SecureRandom from "effect/crypto/SecureRandom";

export interface CdpError {
  readonly code: number;
  readonly message: string;
}

export interface CdpReply {
  readonly result?: unknown;
  readonly error?: CdpError;
}

/** What the hub provides; every call is synchronous and `reply`/`done` run at most once. */
export interface CdpEmulatorHost {
  readonly tabs: () => Iterable<BrowserExtensionTab>;
  readonly tab: (tabId: number) => BrowserExtensionTab | undefined;
  readonly forward: (
    tabId: number,
    sessionId: string | undefined,
    method: string,
    params: unknown,
    reply: (reply: CdpReply) => void,
  ) => void;
  readonly createTab: (url: string, done: (reply: CdpReply) => void, active?: boolean) => void;
  readonly closeTab: (tabId: number, done: (reply: CdpReply) => void) => void;
  readonly activateTab: (tabId: number, done: (reply: CdpReply) => void) => void;
  /** Counts page sessions per tab across clients; the last release resets dirty tabs. */
  readonly retainTab: (tabId: number) => void;
  readonly releaseTab: (tabId: number) => void;
  readonly markTabDirty: (tabId: number) => void;
}

interface CdpCommand {
  readonly id: number;
  readonly method: string;
  readonly sessionId?: string;
  readonly params?: Record<string, unknown>;
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null;

const isCommand = (value: unknown): value is CdpCommand =>
  isRecord(value) && typeof value["id"] === "number" && typeof value["method"] === "string";

const SESSION_NOT_FOUND: CdpError = { code: -32001, message: "Session with given id not found." };
const NO_TARGET: CdpError = { code: -32602, message: "No target with given id found" };
const NOT_ALLOWED: CdpError = { code: -32601, message: "Not allowed through the Ambly extension" };

const TARGET_ID_PATTERN = /^tab-(\d+)$/;

// The emulator announces its own targets; a tab's would describe the whole browser.
const TAB_TARGET_EVENTS = new Set([
  "Target.targetCreated",
  "Target.targetInfoChanged",
  "Target.targetDestroyed",
]);

export const targetIdOf = (tabId: number) => `tab-${tabId}`;

const tabOriginOf = (tab: BrowserExtensionTab | undefined): string | undefined => {
  if (tab === undefined || !URL.canParse(tab.url)) return undefined;
  const origin = new URL(tab.url).origin;
  return origin === "null" ? undefined : origin;
};

/** One CDP client's view of the extension's tabs as a whole browser. */
export class CdpBrowserEmulator {
  readonly #host: CdpEmulatorHost;
  readonly #write: (frame: string) => void;
  /** Sessions this client minted for tabs, by session id. */
  readonly #pageSessions = new Map<string, number>();
  /** Chrome's own iframe and worker sessions inside a tab, passed through unchanged. */
  readonly #childSessions = new Map<string, number>();
  #discovering = false;
  #autoAttaching = false;
  #closed = false;

  constructor(host: CdpEmulatorHost, write: (frame: string) => void) {
    this.#host = host;
    this.#write = write;
  }

  receive(raw: string): void {
    let command: unknown;
    try {
      command = JSON.parse(raw);
    } catch {
      return;
    }
    if (!isCommand(command)) return;
    const { id, method, sessionId } = command;
    const respond = (reply: CdpReply) =>
      this.#send({
        id,
        ...(sessionId === undefined ? {} : { sessionId }),
        ...(reply.error === undefined ? { result: reply.result ?? {} } : { error: reply.error }),
      });
    if (sessionId === undefined) {
      this.#browserCommand(method, command.params ?? {}, respond);
      return;
    }
    const pageTab = this.#pageSessions.get(sessionId);
    const tabId = pageTab ?? this.#childSessions.get(sessionId);
    const targetId = command.params?.["targetId"];
    if (tabId === undefined) {
      respond({ error: SESSION_NOT_FOUND });
      return;
    }
    // Chrome would announce every tab in the browser, so discovery stays browser-level.
    if (method === "Target.setDiscoverTargets") {
      respond({});
      return;
    }
    if (method === "Target.getTargetInfo" && targetId !== undefined) {
      respond(this.#targetInfoReply(targetId));
      return;
    }
    if (method === "Target.detachFromTarget") {
      if (targetId !== undefined) {
        respond({ error: NOT_ALLOWED });
        return;
      }
      const targetSessionId = command.params?.["sessionId"];
      if (typeof targetSessionId === "string" && this.#pageSessions.has(targetSessionId)) {
        this.#detach(targetSessionId, respond);
        return;
      }
      if (targetSessionId === undefined && pageTab !== undefined) {
        this.#detach(sessionId, respond);
        return;
      }
      if (
        typeof targetSessionId === "string" &&
        this.#childSessions.get(targetSessionId) !== tabId
      ) {
        respond({ error: SESSION_NOT_FOUND });
        return;
      }
      if (targetSessionId !== undefined && typeof targetSessionId !== "string") {
        respond({ error: SESSION_NOT_FOUND });
        return;
      }
    }
    const tabOrigin = tabOriginOf(this.#host.tab(tabId));
    if (isDeniedCdpSessionCommand(method, command.params, tabOrigin)) {
      respond({ error: NOT_ALLOWED });
      return;
    }
    if (isMutatingCdpCommand(method)) {
      this.#host.markTabDirty(tabId);
    }
    this.#host.forward(
      tabId,
      pageTab === undefined ? sessionId : undefined,
      method,
      command.params,
      respond,
    );
  }

  tabAdded(tab: BrowserExtensionTab): void {
    if (this.#discovering)
      this.#event("Target.targetCreated", { targetInfo: this.#targetInfo(tab) });
    if (this.#autoAttaching && !this.#hasPageSessionForTab(tab.tabId)) this.#attach(tab);
  }

  tabUpdated(tab: BrowserExtensionTab): void {
    if (this.#discovering) {
      this.#event("Target.targetInfoChanged", { targetInfo: this.#targetInfo(tab) });
    }
  }

  tabRemoved(tabId: number): void {
    const targetId = targetIdOf(tabId);
    const detachedPageSessions: Array<string> = [];
    for (const [sessionId, tab] of this.#pageSessions) {
      if (tab !== tabId) continue;
      this.#pageSessions.delete(sessionId);
      detachedPageSessions.push(sessionId);
    }
    this.#releaseChildren(tabId);
    for (const sessionId of detachedPageSessions) {
      this.#event("Target.detachedFromTarget", { sessionId, targetId });
    }
    if (this.#discovering) this.#event("Target.targetDestroyed", { targetId });
  }

  tabEvent(tabId: number, sessionId: string | undefined, method: string, params: unknown): void {
    if (this.#closed || TAB_TARGET_EVENTS.has(method) || isBlockedCdpEvent(method)) return;
    if (method === "Target.attachedToTarget") {
      const record = isRecord(params) ? params : undefined;
      const child = record?.["sessionId"];
      const info = isRecord(record?.["targetInfo"]) ? record["targetInfo"] : undefined;
      if (typeof child !== "string") return;
      if (!isAllowedChildTargetType(info?.["type"])) {
        if (record?.["waitingForDebugger"] === true) {
          this.#host.forward(
            tabId,
            child,
            "Runtime.runIfWaitingForDebugger",
            undefined,
            () => undefined,
          );
        }
        this.#host.forward(
          tabId,
          undefined,
          "Target.detachFromTarget",
          { sessionId: child },
          () => undefined,
        );
        return;
      }
      if (this.#childSessions.has(child)) return;
      if (this.#deliverTabEvent(tabId, sessionId, method, params)) {
        this.#childSessions.set(child, tabId);
      }
      return;
    }
    if (method === "Target.detachedFromTarget") {
      const child = isRecord(params) ? params["sessionId"] : undefined;
      if (typeof child === "string") {
        if (this.#childSessions.get(child) !== tabId) return;
        this.#childSessions.delete(child);
      }
      this.#deliverTabEvent(tabId, sessionId, method, params);
      return;
    }
    this.#deliverTabEvent(tabId, sessionId, method, params);
  }

  close(): void {
    this.#closed = true;
    for (const tabId of this.#pageSessions.values()) this.#host.releaseTab(tabId);
    this.#pageSessions.clear();
    this.#childSessions.clear();
  }

  #browserCommand(
    method: string,
    params: Record<string, unknown>,
    respond: (reply: CdpReply) => void,
  ): void {
    const tab = this.#tabForTarget(params["targetId"]);
    switch (method) {
      case "Browser.getVersion":
        return respond({
          result: {
            protocolVersion: "1.3",
            product: "Chrome/135.0.0.0",
            revision: "ambly-helium",
            userAgent: "Ambly/Helium",
            jsVersion: "13.5",
          },
        });
      case "Browser.close":
        return respond({ error: NOT_ALLOWED });
      case "Target.setDiscoverTargets": {
        const discover = params["discover"] === true;
        // Chrome announces existing targets before replying; puppeteer waits on them during connect.
        if (discover && !this.#discovering) {
          for (const each of this.#host.tabs()) {
            this.#event("Target.targetCreated", { targetInfo: this.#targetInfo(each) });
          }
        }
        this.#discovering = discover;
        return respond({});
      }
      case "Target.getTargets":
        return respond({
          result: { targetInfos: Array.from(this.#host.tabs(), (each) => this.#targetInfo(each)) },
        });
      case "Target.getTargetInfo":
        if (params["targetId"] === undefined) {
          return respond({
            result: {
              targetInfo: {
                targetId: "browser",
                type: "browser",
                title: "",
                url: "",
                attached: true,
                canAccessOpener: false,
              },
            },
          });
        }
        return respond(this.#targetInfoReply(params["targetId"]));
      case "Target.setAutoAttach": {
        const autoAttach = params["autoAttach"] === true;
        if (autoAttach && !this.#autoAttaching) {
          for (const each of this.#host.tabs()) {
            if (!this.#hasPageSessionForTab(each.tabId)) this.#attach(each);
          }
        }
        this.#autoAttaching = autoAttach;
        return respond({});
      }
      case "Target.attachToTarget":
        // The attach event must precede the reply: puppeteer looks the session up on reply.
        return respond(tab ? { result: { sessionId: this.#attach(tab) } } : { error: NO_TARGET });
      case "Target.detachFromTarget":
        return this.#detach(params["sessionId"], respond);
      case "Target.createTarget": {
        const rawUrl = typeof params["url"] === "string" ? params["url"].trim() : "";
        const url = rawUrl.length === 0 ? "about:blank" : rawUrl;
        if (!isAllowedNavigationUrl(url)) return respond({ error: NOT_ALLOWED });
        const active =
          typeof params["background"] === "boolean" ? !params["background"] : undefined;
        return this.#host.createTab(url, respond, active);
      }
      case "Target.closeTarget":
        if (!tab) return respond({ error: NO_TARGET });
        return this.#host.closeTab(tab.tabId, respond);
      case "Target.activateTarget":
        if (!tab) return respond({ error: NO_TARGET });
        return this.#host.activateTab(tab.tabId, respond);
      case "Target.getBrowserContexts":
        return respond({ result: { browserContextIds: [] } });
      default:
        return respond({ error: { code: -32601, message: `'${method}' wasn't found` } });
    }
  }

  #deliverTabEvent(
    tabId: number,
    sessionId: string | undefined,
    method: string,
    params: unknown,
  ): boolean {
    let delivered = false;
    if (sessionId === undefined) {
      for (const [pageSession, tab] of this.#pageSessions) {
        if (tab !== tabId) continue;
        this.#event(method, params, pageSession);
        delivered = true;
      }
    } else if (this.#childSessions.get(sessionId) === tabId) {
      this.#event(method, params, sessionId);
      delivered = true;
    }
    return delivered;
  }

  #detach(sessionId: unknown, respond: (reply: CdpReply) => void): void {
    if (typeof sessionId !== "string") return respond({ error: SESSION_NOT_FOUND });
    const pageTab = this.#pageSessions.get(sessionId);
    if (pageTab !== undefined) {
      // Other clients share the tab's debugger, so only this client's view lets go.
      this.#pageSessions.delete(sessionId);
      this.#releaseChildren(pageTab);
      this.#event("Target.detachedFromTarget", { sessionId, targetId: targetIdOf(pageTab) });
      this.#host.releaseTab(pageTab);
      return respond({});
    }
    const childTab = this.#childSessions.get(sessionId);
    if (childTab === undefined) return respond({ error: SESSION_NOT_FOUND });
    this.#host.forward(childTab, undefined, "Target.detachFromTarget", { sessionId }, respond);
  }

  #releaseChildren(tabId: number): void {
    if (this.#hasPageSessionForTab(tabId)) return;
    for (const [childSessionId, tab] of this.#childSessions) {
      if (tab !== tabId) continue;
      this.#event("Target.detachedFromTarget", { sessionId: childSessionId });
      this.#childSessions.delete(childSessionId);
    }
  }

  #hasPageSessionForTab(tabId: number): boolean {
    for (const tab of this.#pageSessions.values()) {
      if (tab === tabId) return true;
    }
    return false;
  }

  #attach(tab: BrowserExtensionTab): string {
    const sessionId = SecureRandom.uuidV4Unsafe();
    this.#pageSessions.set(sessionId, tab.tabId);
    this.#host.retainTab(tab.tabId);
    this.#event("Target.attachedToTarget", {
      sessionId,
      targetInfo: this.#targetInfo(tab),
      waitingForDebugger: false,
    });
    return sessionId;
  }

  #targetInfo(tab: BrowserExtensionTab) {
    return {
      targetId: targetIdOf(tab.tabId),
      type: "page",
      title: tab.title,
      url: tab.url,
      attached: this.#hasPageSessionForTab(tab.tabId),
      canAccessOpener: false,
    };
  }

  #targetInfoReply(targetId: unknown): CdpReply {
    const tab = this.#tabForTarget(targetId);
    return tab ? { result: { targetInfo: this.#targetInfo(tab) } } : { error: NO_TARGET };
  }

  #tabForTarget(targetId: unknown): BrowserExtensionTab | undefined {
    if (typeof targetId !== "string") return undefined;
    const match = TARGET_ID_PATTERN.exec(targetId);
    if (!match) return undefined;
    const tabId = Number(match[1]);
    return Number.isSafeInteger(tabId) ? this.#host.tab(tabId) : undefined;
  }

  #event(method: string, params: unknown, sessionId?: string): void {
    this.#send({ method, params: params ?? {}, ...(sessionId === undefined ? {} : { sessionId }) });
  }

  #send(frame: Record<string, unknown>): void {
    if (!this.#closed) this.#write(JSON.stringify(frame));
  }
}
