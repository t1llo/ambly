import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Base64Url from "effect/encoding/Base64Url";

import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import { BrowserExtensionHub } from "./BrowserExtensionHub.ts";

const PAIRING_SECRET = "browser-extension-pairing";
const CDP_TOKEN_SECRET = "browser-extension-cdp-token";

export class BrowserExtensionPairing extends Context.Service<
  BrowserExtensionPairing,
  {
    /** None until a pairing code was shown once. */
    readonly secret: Effect.Effect<Option.Option<Uint8Array>>;
    /** Rotating also drops the connected extension. */
    readonly pairingCode: (rotate: boolean) => Effect.Effect<string>;
    readonly cdpToken: Effect.Effect<string>;
  }
>()("t3/browserExtension/BrowserExtensionPairing") {}

const make = Effect.gen(function* () {
  const store = yield* ServerSecretStore.ServerSecretStore;
  const random = yield* SecureRandom.SecureRandom;
  const hub = yield* BrowserExtensionHub;

  const secret = store.get(PAIRING_SECRET).pipe(Effect.orDie);

  const pairingCode = Effect.fn("BrowserExtensionPairing.pairingCode")(function* (rotate: boolean) {
    if (rotate) {
      yield* store.set(PAIRING_SECRET, yield* random.randomBytes(32));
      yield* hub.revokeExtension;
    }
    return Base64Url.encode(yield* store.getOrCreateRandom(PAIRING_SECRET, 32));
  }, Effect.orDie);

  const cdpToken = store
    .getOrCreateRandom(CDP_TOKEN_SECRET, 32)
    .pipe(Effect.map(Base64Url.encode), Effect.orDie);

  return BrowserExtensionPairing.of({ secret, pairingCode, cdpToken });
});

export const layer = Layer.effect(BrowserExtensionPairing, make);
