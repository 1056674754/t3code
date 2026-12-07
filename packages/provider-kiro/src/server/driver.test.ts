import { assert, describe, it } from "@effect/vitest";
import { ProviderInstanceId, ProviderSetupError } from "@t3tools/contracts";
import { ProviderCredentialError } from "@t3tools/provider-core/server/errors";
import type { ProviderCredentials } from "@t3tools/provider-core/server/ProviderHost";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Sink from "effect/Sink";
import * as Stream from "effect/Stream";
import { ChildProcess, ChildProcessSpawner } from "effect/process";
import { makeKiroAuth } from "./auth.ts";
import { kiroAuthFromWhoami } from "./status.ts";

const encoder = new TextEncoder();

function makeCliHandle(output: {
  readonly stdout?: string;
  readonly stderr?: string;
  readonly code: number;
}) {
  return ChildProcessSpawner.makeHandle({
    pid: ChildProcessSpawner.ProcessId(900_000_020),
    exitCode: Effect.succeed(ChildProcessSpawner.ExitCode(output.code)),
    exitStatus: Effect.succeed({ _tag: "Exited", code: ChildProcessSpawner.ExitCode(output.code) }),
    isRunning: Effect.succeed(false),
    kill: () => Effect.void,
    unref: Effect.succeed(Effect.void),
    stdin: Sink.drain,
    stdout: output.stdout ? Stream.succeed(encoder.encode(output.stdout)) : Stream.empty,
    stderr: output.stderr ? Stream.succeed(encoder.encode(output.stderr)) : Stream.empty,
    all: Stream.empty,
    getInputFd: () => Sink.drain,
    getOutputFd: () => Stream.empty,
  });
}

function makeMemoryCredentials(options: { readonly failRemove?: boolean } = {}): {
  readonly credentials: ProviderCredentials;
  readonly writes: Array<Uint8Array>;
  readonly removes: () => number;
} {
  let stored: Uint8Array | undefined;
  let removeCount = 0;
  const writes: Array<Uint8Array> = [];
  return {
    writes,
    removes: () => removeCount,
    credentials: {
      binding: { owner: "t3", key: "kiro:test" },
      get: Effect.sync(() => Option.fromNullishOr(stored)),
      set: (value) =>
        Effect.sync(() => {
          stored = value;
          writes.push(value);
        }),
      remove: options.failRemove
        ? Effect.fail(new ProviderCredentialError({ operation: "remove", cause: new Error("io") }))
        : Effect.sync(() => {
            removeCount++;
            stored = undefined;
          }),
    },
  };
}

describe("KiroDriver", () => {
  // Outputs recorded from `kiro-cli whoami --format json` on Kiro CLI 2.27.0.
  it("reads the sign-in state from kiro-cli whoami", () => {
    assert.deepEqual(kiroAuthFromWhoami({ code: 1, stdout: '{"account":null}\n' }, {}), {
      status: "unauthenticated",
    });
    assert.deepEqual(
      kiroAuthFromWhoami({ code: 0, stdout: '{"accountType":"ApiKey","email":null}\n' }, {}),
      { status: "authenticated", type: "api_key", label: "Kiro API key" },
    );
    assert.deepEqual(
      kiroAuthFromWhoami(
        { code: 0, stdout: '{"accountType":"BuilderId","email":"dev@example.com"}\n' },
        {},
      ),
      { status: "authenticated", label: "Kiro account", email: "dev@example.com" },
    );
    assert.deepEqual(kiroAuthFromWhoami({ code: 2, stdout: "error: service error" }, {}), {
      status: "unknown",
    });
    assert.deepEqual(kiroAuthFromWhoami(undefined, {}), { status: "unknown" });
  });
});

describe("KiroAuth", () => {
  const instanceId = ProviderInstanceId.make("kiro");
  const owner = "session-1";

  it.effect("strips KIRO_API_KEY and fails device-code login if no device code was announced", () =>
    Effect.gen(function* () {
      let capturedEnv: ChildProcess.CommandOptions["env"];
      const spawner = ChildProcessSpawner.make((command) => {
        if (ChildProcess.isStandardCommand(command)) {
          capturedEnv = command.options.env;
        }
        return Effect.succeed(makeCliHandle({ stdout: "Already logged in.\n", code: 0 }));
      });
      const store = makeMemoryCredentials();
      const auth = yield* makeKiroAuth({
        instanceId,
        binaryPath: "kiro-cli",
        readProcessEnv: Effect.succeed({ PATH: "/usr/bin", KIRO_API_KEY: "secret-key" }),
        credentials: store.credentials,
        onCredentialsChanged: () => Effect.void,
        onAuthenticated: Effect.void,
        onSignedOut: Effect.void,
      }).pipe(Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner));

      yield* auth.controller.start(owner, Effect.void, "kiro-device-code");
      const terminal = yield* auth.controller.subscribe(owner).pipe(
        Stream.filter(
          (state) =>
            state.phase === "succeeded" || state.phase === "failed" || state.phase === "cancelled",
        ),
        Stream.runHead,
        Effect.map(Option.getOrThrow),
      );
      assert.isUndefined(capturedEnv?.KIRO_API_KEY);
      assert.strictEqual(terminal.phase, "failed");
    }).pipe(
      Effect.scoped,
      Effect.provide(SecureRandom.layerWebCrypto),
      Effect.provideService(HostProcess.Platform, "darwin"),
    ),
  );

  it.effect("runs stopSessions before saving an API key and reverts to waiting on failure", () =>
    Effect.gen(function* () {
      const events: Array<string> = [];
      let failStop = true;
      const spawner = ChildProcessSpawner.make(() => Effect.succeed(makeCliHandle({ code: 0 })));
      const store = makeMemoryCredentials();
      const credentials: ProviderCredentials = {
        ...store.credentials,
        set: (value) =>
          Effect.sync(() => {
            events.push("set");
          }).pipe(Effect.andThen(store.credentials.set(value))),
      };
      const auth = yield* makeKiroAuth({
        instanceId,
        binaryPath: "kiro-cli",
        readProcessEnv: Effect.succeed({ PATH: "/usr/bin" }),
        credentials,
        onCredentialsChanged: () => Effect.void,
        onAuthenticated: Effect.void,
        onSignedOut: Effect.void,
      }).pipe(Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner));

      const stopSessions = Effect.suspend(() => {
        events.push("stopSessions");
        return failStop
          ? Effect.fail(
              new ProviderSetupError({
                instanceId,
                operation: "stopSessions",
                detail: "Active session running.",
              }),
            )
          : Effect.void;
      });
      const started = yield* auth.controller.start(owner, stopSessions, "kiro-api-key");
      assert.strictEqual(started.phase, "waiting");
      assert.isNotNull(started.flowId);
      assert.isNotNull(started.interaction);

      const error = yield* Effect.flip(
        auth.controller.respond!(owner, {
          instanceId,
          flowId: started.flowId!,
          interactionId: started.interaction!.id,
          response: { type: "credentials", values: { KIRO_API_KEY: "next-key" } },
        }),
      );
      assert.strictEqual(error.detail, "Active session running.");
      assert.deepEqual(events, ["stopSessions"]);
      assert.strictEqual(store.writes.length, 0);

      const waitingAgain = yield* auth.controller
        .subscribe(owner)
        .pipe(Stream.runHead, Effect.map(Option.getOrThrow));
      assert.strictEqual(waitingAgain.phase, "waiting");
      assert.strictEqual(waitingAgain.message, "Active session running.");

      failStop = false;
      const done = yield* auth.controller.respond!(owner, {
        instanceId,
        flowId: started.flowId!,
        interactionId: started.interaction!.id,
        response: { type: "credentials", values: { KIRO_API_KEY: "next-key" } },
      });
      assert.strictEqual(done.phase, "succeeded");
      assert.deepEqual(events, ["stopSessions", "stopSessions", "set"]);
    }).pipe(
      Effect.scoped,
      Effect.provide(SecureRandom.layerWebCrypto),
      Effect.provideService(HostProcess.Platform, "darwin"),
    ),
  );

  it.effect("fails logout when removing saved credentials fails", () =>
    Effect.gen(function* () {
      let spawned = false;
      let cleared = false;
      const spawner = ChildProcessSpawner.make(() => {
        spawned = true;
        return Effect.succeed(makeCliHandle({ code: 0 }));
      });
      const store = makeMemoryCredentials({ failRemove: true });
      const auth = yield* makeKiroAuth({
        instanceId,
        binaryPath: "kiro-cli",
        readProcessEnv: Effect.succeed({ PATH: "/usr/bin" }),
        credentials: store.credentials,
        onCredentialsChanged: () =>
          Effect.sync(() => {
            cleared = true;
          }),
        onAuthenticated: Effect.void,
        onSignedOut: Effect.void,
      }).pipe(Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner));

      const error = yield* Effect.flip(auth.controller.logout(Effect.void));
      assert.strictEqual(error.operation, "logout");
      assert.isFalse(cleared);
      assert.isFalse(spawned);
    }).pipe(
      Effect.scoped,
      Effect.provide(SecureRandom.layerWebCrypto),
      Effect.provideService(HostProcess.Platform, "darwin"),
    ),
  );

  it.effect("propagates kiro-cli logout failures and allows already-signed-out output", () =>
    Effect.gen(function* () {
      let attempt = 0;
      const spawner = ChildProcessSpawner.make(() => {
        attempt++;
        if (attempt === 1) {
          return Effect.succeed(makeCliHandle({ stderr: "network error\n", code: 1 }));
        }
        return Effect.succeed(makeCliHandle({ stderr: "You are not logged in.\n", code: 1 }));
      });
      const store = makeMemoryCredentials();
      let signedOutCalls = 0;
      const auth = yield* makeKiroAuth({
        instanceId,
        binaryPath: "kiro-cli",
        readProcessEnv: Effect.succeed({ PATH: "/usr/bin" }),
        credentials: store.credentials,
        onCredentialsChanged: () => Effect.void,
        onAuthenticated: Effect.void,
        onSignedOut: Effect.sync(() => {
          signedOutCalls++;
        }),
      }).pipe(Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner));

      const firstError = yield* Effect.flip(auth.controller.logout(Effect.void));
      assert.strictEqual(firstError.operation, "logout");
      assert.strictEqual(signedOutCalls, 0);
      assert.strictEqual(attempt, 1);

      const retried = yield* auth.controller.logout(Effect.void);
      assert.strictEqual(retried.phase, "idle");
      assert.strictEqual(attempt, 2);
      assert.strictEqual(signedOutCalls, 1);
    }).pipe(
      Effect.scoped,
      Effect.provide(SecureRandom.layerWebCrypto),
      Effect.provideService(HostProcess.Platform, "darwin"),
    ),
  );
});
