import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";

import * as ServerSecretStore from "../auth/ServerSecretStore.ts";

const PAIRING_SECRET = "browser-extension-pairing";
const CDP_TOKEN_SECRET = "browser-extension-cdp-token";

export class BrowserExtensionPairing extends Context.Service<
  BrowserExtensionPairing,
  {
    /** None until a pairing code was shown once. */
    readonly secret: Effect.Effect<Option.Option<Uint8Array>>;
    readonly pairingCode: (rotate: boolean) => Effect.Effect<string>;
    readonly cdpToken: Effect.Effect<string>;
  }
>()("t3/browserExtension/BrowserExtensionPairing") {}

export const make = Effect.gen(function* () {
  const store = yield* ServerSecretStore.ServerSecretStore;
  const toBase64Url = (bytes: Uint8Array) => Buffer.from(bytes).toString("base64url");

  const secret = store.get(PAIRING_SECRET).pipe(Effect.orDie);

  const pairingCode = Effect.fn("BrowserExtensionPairing.pairingCode")(function* (rotate: boolean) {
    if (rotate) {
      yield* store.set(PAIRING_SECRET, crypto.getRandomValues(new Uint8Array(32)));
    }
    return toBase64Url(yield* store.getOrCreateRandom(PAIRING_SECRET, 32));
  }, Effect.orDie);

  const cdpToken = store
    .getOrCreateRandom(CDP_TOKEN_SECRET, 32)
    .pipe(Effect.map(toBase64Url), Effect.orDie);

  return BrowserExtensionPairing.of({ secret, pairingCode, cdpToken });
});

export const layer = Layer.effect(BrowserExtensionPairing, make);
