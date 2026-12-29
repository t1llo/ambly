# Helium extension

The Ambly extension lets agents work in your own Helium browser, with your logins and sessions, instead of the built-in browser. Agents only see the tabs you put in a tab group named **Ambly**, plus any tabs they open themselves, which land in that group in the background.

Everything stays local: the extension talks only to your local Ambly server on `127.0.0.1`.

## Set it up

1. Open **Settings → Browser → Helium extension** in Ambly. Click **Open folder** to reveal the unpacked `extension` folder, or **Copy folder path** to copy its full path. Open `helium://extensions` in Helium, turn on **Developer mode**, click **Load unpacked**, and select that `extension` folder. On macOS, press `Cmd+Shift+G` in Helium's file dialog and paste the folder path if the hidden `.ambly` folder does not appear. Ambly keeps the folder updated automatically.
2. Copy the pairing code from **Settings → Browser → Helium extension**, click the Ambly extension icon in Helium, paste the code, and save.
3. Done. Once paired, new agent threads automatically get built-in `helium-browser` tools, with no `npx` command or external MCP configuration needed.

When Ambly updates the extension on disk, both Settings and the extension popup show an update notice with a one-click **Reload** action.

## Share and unshare tabs

- **Share a tab**: press `Alt+Shift+A` (`⌥⇧A` on macOS), click **Share this tab** in the Ambly popup, right-click the page and choose the Ambly context menu item, or drag the tab into the **Ambly** tab group.
- **Unshare a tab**: press `Alt+Shift+A` (`⌥⇧A`) again, drag the tab out of the **Ambly** group, remove it from the group in Settings or the popup (leaving the tab open in Helium), or close it. Agents lose access immediately.
- **Multi-tab control**: `new_page` opens tabs inside the **Ambly** group in the background by default, and supports opening multiple tabs in parallel as well as closing multiple tabs. You can focus, unshare, or close shared tabs from Settings or the extension popup.
- Browser-internal pages (such as new tab, `chrome://`, or `helium://` pages) are never shared, even inside the **Ambly** group.
- After 45 seconds of inactivity on a tab, Ambly automatically releases the debugger, resets temporary overrides such as emulated viewports, and dismisses Helium's debugging banner.

## Pause, stop, and protected domains

- **Pause / Stop**: pause agent access immediately from the on-page Ambly pill, the extension popup, or **Pause agents** in Settings without unpairing or losing your tab group. While paused, all agent actions are blocked until you resume. Clicking **Cancel** on Helium's debugging banner also pauses agent access and ungroups all shared tabs.
- **Protected domains**: configure the protected domains blocklist in the extension popup to keep sensitive sites (such as banking, password managers, or email) off-limits to agents. Matching tabs are unshared and blocked immediately, and entries support hostnames, full URLs, and internationalized domain names (IDNs).

## Good to know

- Agents can navigate any non-protected shared tab using your logins. Share only tabs you are comfortable handing over.
- Generating a **New code** in Settings disconnects the extension until you paste the new code into Helium.
- Clicking **Unpair** in Settings disconnects the extension, clears the pairing secret and `cdp.json`, and stops adding `helium-browser` tools to new threads.
- If a second Helium profile pairs with the same Ambly instance, the newest connection wins and the other backs off before retrying.

## Advanced: External CDP

Ambly also exposes a local Chrome DevTools Protocol (CDP) endpoint scoped to your shared **Ambly** tabs and keeps its connection file up to date at `~/.ambly/userdata/browser-extension/cdp.json` (also shown under **Advanced** in **Settings → Browser → Helium extension**).

External CDP clients such as Playwright or `chrome-devtools-mcp` can point at that `cdp.json` file to connect through the same tab-group isolation:

```bash
npx -y chrome-devtools-mcp --config ~/.ambly/userdata/browser-extension/cdp.json
```
