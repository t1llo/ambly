import { BROWSER_EXTENSION_CDP_ROUTE } from "@t3tools/contracts/browserExtension";
import { writeFileStringAtomically } from "@t3tools/shared/atomicWrite";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";

import { ServerConfig } from "../config.ts";
import { BrowserExtensionPairing } from "./BrowserExtensionPairing.ts";

// chrome-devtools-mcp takes `--wsHeaders` as a JSON string, so the headers are encoded twice.
const cdpConfigContents = (port: number, token: string) =>
  JSON.stringify({
    wsEndpoint: `ws://127.0.0.1:${port}${BROWSER_EXTENSION_CDP_ROUTE}`,
    wsHeaders: JSON.stringify({ Authorization: `Bearer ${token}` }),
  });

export const cdpConfigPath = (stateDir: string, path: Path.Path): string =>
  path.join(stateDir, "browser-extension", "cdp.json");

export const removeCdpConfigFile = Effect.fn("BrowserExtension.removeCdpConfigFile")(
  function* () {
    const config = yield* ServerConfig;
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const filePath = cdpConfigPath(config.stateDir, path);
    yield* fs.remove(filePath, { force: true }).pipe(
      Effect.catchIf(
        (cause) => cause.reason._tag === "NotFound",
        () => Effect.void,
      ),
    );
  },
  Effect.catch((cause) =>
    Effect.logWarning("Failed to remove the browser extension CDP config", { cause }),
  ),
);

/** Where chrome-devtools-mcp reads the endpoint and token; rewritten after every bind since the port moves. */
export const writeCdpConfigFile = Effect.fn("BrowserExtension.writeCdpConfigFile")(
  function* (port: number) {
    const config = yield* ServerConfig;
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const pairing = yield* BrowserExtensionPairing;
    const secret = yield* pairing.secret;
    if (Option.isNone(secret)) {
      yield* removeCdpConfigFile();
      return;
    }
    const token = yield* pairing.cdpToken;
    const filePath = cdpConfigPath(config.stateDir, path);
    const directory = path.dirname(filePath);
    const dirStat = yield* fs.lstat(directory).pipe(Effect.orElseSucceed(() => null));
    if (dirStat?.type === "SymbolicLink") {
      yield* fs.remove(directory, { force: true });
    }
    yield* fs.makeDirectory(directory, { recursive: true, mode: 0o700 });
    yield* fs.chmod(directory, 0o700);
    const fileStat = yield* fs.lstat(filePath).pipe(Effect.orElseSucceed(() => null));
    if (fileStat?.type === "SymbolicLink") {
      yield* fs.remove(filePath, { force: true });
    }
    yield* writeFileStringAtomically({ filePath, contents: cdpConfigContents(port, token) });
    // The atomic write keeps a replaced file's mode, which may be wider than owner-only.
    yield* fs.chmod(filePath, 0o600);
  },
  Effect.catch((cause) =>
    Effect.logWarning("Failed to write the browser extension CDP config", { cause }),
  ),
);
