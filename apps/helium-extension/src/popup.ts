import type { ConnectionStatus } from "./connection.ts";
import { decodePairingCode } from "./proof.ts";
import { AMBLY_GROUP_TITLE } from "./tabGroups.ts";

const element = <T extends HTMLElement>(id: string) => document.getElementById(id) as T;

const statusLine = element<HTMLParagraphElement>("status");
const form = element<HTMLFormElement>("pair");
const input = element<HTMLInputElement>("code");
const error = element<HTMLParagraphElement>("error");
const unpair = element<HTMLButtonElement>("unpair");
element<HTMLParagraphElement>("hint").textContent =
  `Agents can use the tabs you put in a tab group named "${AMBLY_GROUP_TITLE}" in Helium.`;

const describe = (state: ConnectionStatus, tabCount: number) => {
  switch (state) {
    case "unpaired":
      return "Not paired";
    case "connecting":
      return "Connecting...";
    case "connected":
      return `Connected, ${tabCount} ${tabCount === 1 ? "tab" : "tabs"} shared`;
    case "disconnected":
      return "Not connected";
    case "replaced":
      return "Another browser took over. Retrying in 5 minutes.";
    case "revoked":
      return "Pairing code rejected, paste a new code from Ambly Settings";
  }
};

const render = async () => {
  const [{ pairingSecret }, { status }] = await Promise.all([
    chrome.storage.local.get("pairingSecret"),
    chrome.storage.session.get("status"),
  ]);
  const paired = typeof pairingSecret === "string";
  const stored = (status ?? {}) as { state?: ConnectionStatus; tabCount?: number };
  const state = paired ? (stored.state ?? "connecting") : "unpaired";
  statusLine.textContent = describe(state, stored.tabCount ?? 0);
  unpair.disabled = !paired;
};

form.addEventListener("submit", (event) => {
  event.preventDefault();
  const code = input.value.trim();
  error.hidden = decodePairingCode(code) !== undefined;
  if (!error.hidden) {
    error.textContent = "That is not a pairing code.";
    return;
  }
  input.value = "";
  // savedAt makes a re-save of the same code still restart the connection.
  void chrome.storage.local.set({ pairingSecret: code, savedAt: Date.now() });
});

unpair.addEventListener("click", () => {
  void chrome.storage.local.clear();
});

chrome.storage.onChanged.addListener(() => void render());
void render();
