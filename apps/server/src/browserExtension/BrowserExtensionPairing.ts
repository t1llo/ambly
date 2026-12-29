import * as Context from "effect/Context";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Effect from "effect/Effect";
import * as Base64Url from "effect/encoding/Base64Url";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as PubSub from "effect/PubSub";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";

import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import { BrowserExtensionHub } from "./BrowserExtensionHub.ts";

const PAIRING_SECRET = "browser-extension-pairing";
const CDP_TOKEN_SECRET = "browser-extension-cdp-token";
const CHANGES_PUBSUB_CAPACITY = 16;

export class BrowserExtensionPairing extends Context.Service<
  BrowserExtensionPairing,
  {
    /** None until a pairing code was shown once. */
    readonly secret: Effect.Effect<Option.Option<Uint8Array>>;
    readonly isPaired: Effect.Effect<boolean>;
    /** Rotating rotates both secrets and drops the connected extension and CDP clients. */
    readonly pairingCode: (rotate: boolean) => Effect.Effect<string>;
    readonly unpair: Effect.Effect<void>;
    readonly cdpToken: Effect.Effect<string>;
    readonly changes: Stream.Stream<void>;
  }
>()("t3/browserExtension/BrowserExtensionPairing") {}

const make = Effect.gen(function* () {
  const store = yield* ServerSecretStore.ServerSecretStore;
  const random = yield* SecureRandom.SecureRandom;
  const hub = yield* BrowserExtensionHub;
  const lock = yield* Semaphore.make(1);
  const changesPubSub = yield* PubSub.sliding<void>(CHANGES_PUBSUB_CAPACITY);

  let cachedSecret: Option.Option<Uint8Array> | undefined;
  let cachedCdpToken: string | undefined;

  const notifyChanged = Effect.gen(function* () {
    yield* PubSub.publish(changesPubSub, undefined);
    yield* hub.notifyStateChanged;
  });

  const secret = Effect.suspend(() => {
    if (cachedSecret !== undefined) return Effect.succeed(cachedSecret);
    return lock.withPermits(1)(
      Effect.gen(function* () {
        if (cachedSecret !== undefined) return cachedSecret;
        const loaded = yield* store.get(PAIRING_SECRET).pipe(Effect.orDie);
        cachedSecret = loaded;
        return loaded;
      }),
    );
  });

  const isPaired = Effect.map(secret, Option.isSome);

  const pairingCode = Effect.fn("BrowserExtensionPairing.pairingCode")(function* (rotate: boolean) {
    return yield* lock.withPermits(1)(
      Effect.gen(function* () {
        if (rotate) {
          const nextPairing = yield* random.randomBytes(32);
          const nextCdpToken = yield* random.randomBytes(32);
          cachedSecret = undefined;
          cachedCdpToken = undefined;
          yield* store.set(PAIRING_SECRET, nextPairing);
          cachedSecret = Option.some(nextPairing);
          yield* store.set(CDP_TOKEN_SECRET, nextCdpToken);
          cachedCdpToken = Base64Url.encode(nextCdpToken);
          yield* hub.revokeExtension;
          yield* notifyChanged;
          return Base64Url.encode(nextPairing);
        }

        if (cachedSecret !== undefined && Option.isSome(cachedSecret)) {
          return Base64Url.encode(cachedSecret.value);
        }

        const existing = yield* store.get(PAIRING_SECRET);
        if (Option.isSome(existing)) {
          cachedSecret = existing;
          return Base64Url.encode(existing.value);
        }

        const created = yield* store.getOrCreateRandom(PAIRING_SECRET, 32);
        cachedSecret = Option.some(created);
        yield* notifyChanged;
        return Base64Url.encode(created);
      }),
    );
  }, Effect.orDie);

  const unpair = lock
    .withPermits(1)(
      Effect.gen(function* () {
        cachedSecret = undefined;
        cachedCdpToken = undefined;
        yield* store.remove(PAIRING_SECRET);
        yield* store.remove(CDP_TOKEN_SECRET);
        cachedSecret = Option.none();
        cachedCdpToken = undefined;
        yield* hub.revokeExtension;
        yield* notifyChanged;
      }),
    )
    .pipe(Effect.withSpan("BrowserExtensionPairing.unpair"), Effect.orDie);

  const cdpToken = Effect.suspend(() => {
    if (cachedCdpToken !== undefined) return Effect.succeed(cachedCdpToken);
    return lock.withPermits(1)(
      Effect.gen(function* () {
        if (cachedCdpToken !== undefined) return cachedCdpToken;
        const encoded = Base64Url.encode(
          yield* store.getOrCreateRandom(CDP_TOKEN_SECRET, 32).pipe(Effect.orDie),
        );
        cachedCdpToken = encoded;
        return encoded;
      }),
    );
  });

  return BrowserExtensionPairing.of({
    secret,
    isPaired,
    pairingCode,
    unpair,
    cdpToken,
    changes: Stream.fromPubSub(changesPubSub),
  });
});

export const layer = Layer.effect(BrowserExtensionPairing, make);
