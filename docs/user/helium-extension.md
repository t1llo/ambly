# Helium extension

The Ambly extension lets agents work in your own Helium browser, with your logins, instead of the built-in browser. Agents only see the tabs you put in a tab group named **Ambly**, plus the tabs they open themselves, which land in that group in the background.

Everything stays on your Mac: the extension talks only to the Ambly app on `127.0.0.1`.

## Set it up

1. Open `helium://extensions`, turn on **Developer mode**, click **Load unpacked**, and choose the extension's `dist` folder (`apps/helium-extension/dist` in the Ambly repository, after `vp run build` there).
2. In the Ambly desktop app, open **Settings → Browser → Helium extension** and copy the pairing code.
3. Click the Ambly extension icon in Helium, paste the code, and save. The icon shows a blue dot once it is connected.
4. Give agents the browser tools by adding this MCP server (for example by asking an agent to add it):

   ```
   npx --prefer-offline -y chrome-devtools-mcp@1.14.0
     --config ~/.ambly/userdata/browser-extension/cdp.json
     --no-usage-statistics --no-performance-crux --backgroundNewPages
   env: CHROME_DEVTOOLS_MCP_NO_USAGE_STATISTICS=1
        CHROME_DEVTOOLS_MCP_NO_UPDATE_CHECKS=1
        CHROME_DEVTOOLS_MCP_NO_CONFIG_DISCOVERY=1
   ```

   Ambly keeps that file up to date, so the tools find Ambly even when its port changes. Agent sessions started before adding the server need a new session.

   Name the server entry `helium-browser`: agents recognize it by that name and only then get guidance on when to use it.

## Share and unshare tabs

- **Share a tab**: drag it into the **Ambly** tab group, or right-click it and add it to a new group named `Ambly`.
- **Take it back**: drag it out of the group or close it. Agents lose access right away.
- While agents can reach a tab, Helium shows "Ambly started debugging this browser". Clicking **Cancel** on that banner takes every tab out of the Ambly group.
- Browser pages such as new tab or settings pages are never shared, even inside the group.
- When the last agent leaves a tab, its changes to the tab (for example a simulated screen size) are reset.

## Good to know

- Agents can navigate a shared tab to any site, using your logins. Share only tabs you are comfortable handing over.
- **New code** in Settings disconnects the extension until you paste the new code into it.
- If a second Helium profile is paired too, the newest one wins and the other waits five minutes before trying again.
