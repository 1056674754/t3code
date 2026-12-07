import { ProviderSetupError, type ProviderInstanceId } from "@t3tools/contracts";
import * as ProviderHost from "@t3tools/provider-core/server/ProviderHost";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

const EnvVarsJson = Schema.fromJsonString(Schema.Record(Schema.String, Schema.String));
const decodeEnvVars = Schema.decodeUnknownOption(EnvVarsJson);
const encodeEnvVars = Schema.encodeEffect(EnvVarsJson);

interface AcpRegistryEnvCredentialStore {
  readonly read: Effect.Effect<Readonly<Record<string, string>>>;
  readonly hasStored: Effect.Effect<boolean>;
  readonly mergeAndSave: (
    vars: Readonly<Record<string, string>>,
  ) => Effect.Effect<void, ProviderSetupError>;
  readonly clear: Effect.Effect<void, ProviderSetupError>;
}

export function mergeAcpRegistryEnvVars(
  base: NodeJS.ProcessEnv,
  vars: Readonly<Record<string, string>>,
  windows: boolean,
): NodeJS.ProcessEnv {
  const next: NodeJS.ProcessEnv = { ...base };
  for (const [name, value] of Object.entries(vars)) {
    if (windows) {
      const upper = name.toUpperCase();
      for (const existing of Object.keys(next)) {
        if (existing.toUpperCase() === upper) delete next[existing];
      }
      next[upper] = value;
    } else {
      next[name] = value;
    }
  }
  return next;
}

export function readAcpRegistryEnvVar(
  env: NodeJS.ProcessEnv,
  name: string,
  windows: boolean,
): string | undefined {
  if (!windows) return env[name];
  const upper = name.toUpperCase();
  const match = Object.keys(env).findLast((key) => key.toUpperCase() === upper);
  return match === undefined ? undefined : env[match];
}

export const makeAcpRegistryEnvCredentialStore = Effect.fn("makeAcpRegistryEnvCredentialStore")(
  function* (instanceId: ProviderInstanceId) {
    const host = yield* ProviderHost.ProviderHost;
    const store = yield* host.credentials("acp-registry-env", instanceId);

    const readOrFail = store.get.pipe(
      Effect.map((bytes): Readonly<Record<string, string>> => {
        if (Option.isNone(bytes)) return {};
        const parsed = decodeEnvVars(new TextDecoder().decode(bytes.value));
        return Option.getOrElse(parsed, () => ({}));
      }),
    );

    const read: Effect.Effect<Readonly<Record<string, string>>> = readOrFail.pipe(
      Effect.orElseSucceed(() => ({})),
    );

    const hasStored = read.pipe(Effect.map((vars) => Object.keys(vars).length > 0));

    const mergeAndSave = Effect.fn("AcpRegistryEnvCredentialStore.mergeAndSave")(function* (
      vars: Readonly<Record<string, string>>,
    ) {
      const existing = yield* readOrFail.pipe(
        Effect.mapError(
          (cause) =>
            new ProviderSetupError({
              instanceId,
              operation: "save",
              detail: "Could not read existing saved credentials. Try again.",
              cause,
            }),
        ),
      );
      const merged = { ...existing, ...vars };
      const encoded = yield* encodeEnvVars(merged).pipe(
        Effect.mapError(
          (cause) =>
            new ProviderSetupError({
              instanceId,
              operation: "save",
              detail: "Could not encode the entered credentials. Try again.",
              cause,
            }),
        ),
      );
      yield* store.set(new TextEncoder().encode(encoded)).pipe(
        Effect.mapError(
          (cause) =>
            new ProviderSetupError({
              instanceId,
              operation: "save",
              detail: "Could not save the entered credentials. Try again.",
              cause,
            }),
        ),
      );
    });

    const clear = store.remove.pipe(
      Effect.mapError(
        (cause) =>
          new ProviderSetupError({
            instanceId,
            operation: "logout",
            detail: "Could not clear the saved credentials. Try again.",
            cause,
          }),
      ),
    );

    return {
      read,
      hasStored,
      mergeAndSave,
      clear,
    } satisfies AcpRegistryEnvCredentialStore;
  },
);
