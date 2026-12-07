import {
  AntigravitySettings,
  ClaudeSettings,
  CodexSettings,
  ProviderDriverKind,
  type ProviderInstallCancelInput,
  type ProviderInstallStartInput,
  type ProviderInstallState,
  type ProviderInstanceId,
  ProviderSetupError,
  type ProviderSetupInput,
  type ServerSettings as ServerSettingsType,
} from "@t3tools/contracts";
import { compareSemverVersions, parseSemver } from "@t3tools/shared/semver";
import { resolveCommandPath } from "@t3tools/shared/shell";
import type { VendorCliInstallDriver } from "@t3tools/shared/vendorCliInstall";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";

import * as CodexInstallation from "./CodexInstallation.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as AntigravityInstallation from "./AntigravityInstallation.ts";
import * as ClaudeInstallation from "./ClaudeInstallation.ts";
import * as FxInstallation from "./FxInstallation.ts";
import {
  buildManagedHarnessInstallerMap,
  ManagedHarnessExtraInstallers,
  type ManagedHarnessInstallError,
  type ManagedHarnessInstaller,
  type ManagedHarnessStartOptions,
} from "./ManagedHarnessInstaller.ts";
import { deriveProviderInstanceConfigMap } from "./ProviderInstanceRegistryHydration.ts";
import * as ProviderInstanceRegistry from "./ProviderInstanceRegistry.ts";
import * as ProviderRegistry from "./ProviderRegistry.ts";
import * as VendorCliInstallation from "./VendorCliInstallation.ts";
import {
  mergeProviderInstanceEnvironment,
  withVendorCliInstallPath,
} from "@t3tools/provider-core/server/instanceEnvironment";

const ANTIGRAVITY = ProviderDriverKind.make("antigravity");
const CODEX = ProviderDriverKind.make("codex");
const CLAUDE = ProviderDriverKind.make("claudeAgent");
const hasBinaryPath = Schema.is(Schema.Struct({ binaryPath: Schema.String }));
const decodeCodexSettings = Schema.decodeUnknownEffect(CodexSettings);
const decodeAntigravitySettings = Schema.decodeUnknownEffect(AntigravitySettings);
const decodeClaudeSettings = Schema.decodeUnknownEffect(ClaudeSettings);
const isTerminal = (state: ProviderInstallState) =>
  state.phase === "succeeded" || state.phase === "failed" || state.phase === "cancelled";

function isNewerVersion(candidate: string, current: string): boolean {
  if (parseSemver(candidate) && parseSemver(current)) {
    return compareSemverVersions(candidate, current) > 0;
  }
  return candidate !== current;
}

function enrichInstallState(
  state: ProviderInstallState,
  settings: ServerSettingsType,
): ProviderInstallState {
  const pinnedVersion = settings.managedHarnessVersions[state.driver] ?? null;
  const latestVersion = state.latestVersion ?? state.version ?? null;
  const updateAvailable =
    pinnedVersion === null &&
    state.source !== "local" &&
    state.installedVersion !== null &&
    latestVersion !== null &&
    isNewerVersion(latestVersion, state.installedVersion);
  const availableVersions = state.availableVersions
    ? state.availableVersions
    : [
        ...new Set(
          [state.installedVersion, latestVersion, pinnedVersion].filter((v): v is string =>
            Boolean(v),
          ),
        ),
      ];
  return {
    ...state,
    latestVersion,
    pinnedVersion,
    autoUpdateEnabled: settings.autoUpdateManagedHarnesses,
    updateAvailable,
    availableVersions,
  };
}

function adaptCodexInstaller(
  codex: CodexInstallation.CodexInstallation["Service"],
): ManagedHarnessInstaller {
  return {
    driver: CODEX,
    managedDirectory: codex.managedDirectory,
    state: codex.state,
    changes: codex.changes,
    start: (options) =>
      options?.version && codex.startVersion ? codex.startVersion(options.version) : codex.start,
    cancel: (operationId) => codex.cancel(operationId),
    checkForUpdate: codex.checkForUpdate,
    remove: (protectedBinaryPaths) => codex.remove(protectedBinaryPaths),
    defaultBinaryName: "codex",
  };
}

function adaptAntigravityInstaller(
  antigravity: AntigravityInstallation.AntigravityInstallation["Service"],
): ManagedHarnessInstaller {
  return {
    driver: ANTIGRAVITY,
    managedDirectory: antigravity.managedDirectory,
    state: antigravity.state,
    changes: antigravity.changes,
    start: () => antigravity.start,
    cancel: (operationId) => antigravity.cancel(operationId),
    checkForUpdate: antigravity.checkForUpdate,
    remove: (protectedBinaryPaths) => antigravity.remove(protectedBinaryPaths),
    refreshModelsOnInstall: true,
  };
}

export class ProviderInstallation extends Context.Service<
  ProviderInstallation,
  {
    readonly start: (
      input: ProviderInstallStartInput,
    ) => Effect.Effect<ProviderInstallState, ProviderSetupError>;
    readonly cancel: (
      input: ProviderInstallCancelInput,
    ) => Effect.Effect<ProviderInstallState, ProviderSetupError>;
    readonly subscribe: (
      input: ProviderSetupInput,
    ) => Stream.Stream<ProviderInstallState, ProviderSetupError>;
    readonly remove: (
      input: ProviderSetupInput,
    ) => Effect.Effect<ProviderInstallState, ProviderSetupError>;
    readonly checkForUpdates: (
      input: ProviderSetupInput,
    ) => Effect.Effect<ProviderInstallState, ProviderSetupError>;
    readonly listInstallers: Effect.Effect<ReadonlyArray<ManagedHarnessInstaller>>;
    readonly getInstaller: (
      driver: ProviderDriverKind,
    ) => Effect.Effect<ManagedHarnessInstaller | undefined>;
  }
>()("t3/provider/providerInstallation") {}

type InstallationError =
  | ManagedHarnessInstallError
  | VendorCliInstallation.VendorCliInstallationError;

/** One instance's installer: T3's managed download, or the vendor's own script. */
interface InstallRoute {
  readonly start: (
    options?: ManagedHarnessStartOptions,
  ) => Effect.Effect<ProviderInstallState, InstallationError>;
  readonly cancel: (operationId: string) => Effect.Effect<ProviderInstallState, InstallationError>;
  readonly state: Effect.Effect<ProviderInstallState>;
  readonly changes: Stream.Stream<ProviderInstallState>;
  readonly checkForUpdate: Effect.Effect<void>;
  readonly remove:
    | ((
        protectedPaths: ReadonlyArray<string>,
      ) => Effect.Effect<ProviderInstallState, InstallationError>)
    | undefined;
}

const make = Effect.fn("makeProviderInstallation")(function* () {
  const antigravityInstallation = yield* AntigravityInstallation.AntigravityInstallation;
  const codexInstallation = yield* CodexInstallation.CodexInstallation;
  const vendorInstallation = yield* VendorCliInstallation.VendorCliInstallation;
  const claudeInstallation = yield* Effect.serviceOption(ClaudeInstallation.ClaudeInstallation);
  const fxInstallation = yield* Effect.serviceOption(FxInstallation.FxInstallation);
  const extraInstallers = yield* ManagedHarnessExtraInstallers;
  const instances = yield* ProviderInstanceRegistry.ProviderInstanceRegistry;
  const providers = yield* ProviderRegistry.ProviderRegistry;
  const settings = yield* ServerSettings.ServerSettingsService;
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const scope = yield* Effect.scope;

  const codexInstaller = adaptCodexInstaller(codexInstallation);
  const antigravityInstaller = adaptAntigravityInstaller(antigravityInstallation);
  const builtInInstallers: ManagedHarnessInstaller[] = [
    codexInstaller,
    antigravityInstaller,
    ...(Option.isSome(claudeInstallation) ? [claudeInstallation.value] : []),
    ...(Option.isSome(fxInstallation) ? [fxInstallation.value] : []),
    ...extraInstallers,
  ];
  const installerRegistry = buildManagedHarnessInstallerMap(builtInInstallers);
  const listInstallers: ReadonlyArray<ManagedHarnessInstaller> = [...installerRegistry.values()];

  const readSettings = Effect.fn("ProviderInstallation.readSettings")(function* (
    instanceId: ProviderInstanceId,
    operation: string,
  ) {
    return yield* settings.getSettings.pipe(
      Effect.mapError(
        () =>
          new ProviderSetupError({
            instanceId,
            operation,
            detail: "Could not read provider installation settings.",
          }),
      ),
    );
  });

  const managedRoute = (installer: ManagedHarnessInstaller): InstallRoute => ({
    start: (options) => installer.start(options),
    cancel: (operationId) => installer.cancel(operationId),
    state: installer.state,
    changes: installer.changes,
    checkForUpdate: installer.checkForUpdate,
    remove: (protectedPaths) =>
      installer.remove(protectedPaths).pipe(Effect.andThen(installer.state)),
  });

  const vendorRoute = (driver: VendorCliInstallDriver, env: NodeJS.ProcessEnv): InstallRoute => ({
    start: () => vendorInstallation.start({ driver, env }),
    cancel: (operationId) => vendorInstallation.cancel(driver, operationId),
    state: vendorInstallation.state(driver),
    changes: vendorInstallation.changes(driver),
    checkForUpdate: Effect.void,
    remove: undefined,
  });

  const codexExistingRoute = (env: NodeJS.ProcessEnv): InstallRoute => {
    const managed = managedRoute(codexInstaller);
    const vendorStart = vendorInstallation.start({ driver: "codex", env });
    return {
      start: (options) => (options?.version ? managed.start(options) : vendorStart),
      cancel: (operationId) =>
        vendorInstallation.cancel("codex", operationId).pipe(
          Effect.catchTags({
            VendorCliInstallationError: () => codexInstaller.cancel(operationId),
          }),
        ),
      state: Effect.all([vendorInstallation.state("codex"), codexInstaller.state]).pipe(
        Effect.map(([vendor, runtime]) => (vendor.phase === "idle" ? runtime : vendor)),
      ),
      changes: Stream.zipLatest(vendorInstallation.changes("codex"), codexInstaller.changes).pipe(
        Stream.map(([vendor, runtime]) => (vendor.phase === "idle" ? runtime : vendor)),
      ),
      checkForUpdate: codexInstaller.checkForUpdate,
      remove: undefined,
    };
  };

  const claudeRoute = (
    env: NodeJS.ProcessEnv,
    installer: ManagedHarnessInstaller,
  ): InstallRoute => {
    const managed = managedRoute(installer);
    const vendorStart = vendorInstallation.start({
      driver: "claudeAgent",
      env,
      fallback: {
        start: installer.start(),
        state: installer.state,
        changes: installer.changes,
        cancel: installer.cancel,
      },
    });
    return {
      ...managed,
      start: (options) =>
        options?.version
          ? managed.start(options)
          : Effect.all([vendorInstallation.state("claudeAgent"), installer.state]).pipe(
              Effect.flatMap(([vendor, runtime]) => {
                if (vendor.phase !== "idle" && !isTerminal(vendor)) return vendorStart;
                if (runtime.canRemove || runtime.source === "local") return managed.start();
                return vendorStart;
              }),
            ),
      cancel: (operationId) =>
        vendorInstallation.cancel("claudeAgent", operationId).pipe(
          Effect.catchTags({
            VendorCliInstallationError: () => installer.cancel(operationId),
          }),
        ),
      state: Effect.all([vendorInstallation.state("claudeAgent"), installer.state]).pipe(
        Effect.map(([vendor, runtime]) => (vendor.phase === "idle" ? runtime : vendor)),
      ),
      changes: Stream.zipLatest(vendorInstallation.changes("claudeAgent"), installer.changes).pipe(
        Stream.map(([vendor, runtime]) => (vendor.phase === "idle" ? runtime : vendor)),
      ),
    };
  };

  // Google's script first, so `agy` lands on PATH like a manual install; the managed runtime
  // when the script fails or its CLI cannot run here. Clients see one operation either way.
  // A managed runtime that is already there keeps its own updates and reinstalls, and a compatible
  // `agy` already on PATH means the user asked for the managed runtime (the script would stop there).
  const antigravityRoute = (env: NodeJS.ProcessEnv): InstallRoute => {
    const managed = managedRoute(antigravityInstaller);
    const compatiblePath = antigravityInstallation.resolveCompatiblePath(env);
    const vendorStart = vendorInstallation.start({
      driver: "antigravity",
      env,
      verify: compatiblePath.pipe(
        Effect.mapError(
          (cause) =>
            new VendorCliInstallation.VendorCliInstallationError({
              driver: "antigravity",
              operation: "verify",
              detail: cause.detail,
              cause,
            }),
        ),
        Effect.filterOrFail(
          (executable) => executable !== null,
          () =>
            new VendorCliInstallation.VendorCliInstallationError({
              driver: "antigravity",
              operation: "verify",
              detail: "No compatible Antigravity CLI is on PATH.",
            }),
        ),
      ),
      fallback: antigravityInstallation,
    });
    return {
      ...managed,
      // A running vendor install owns the work, even after its fallback made a managed runtime.
      start: (options) =>
        options?.version
          ? managed.start(options)
          : Effect.all([
              vendorInstallation.state("antigravity"),
              antigravityInstallation.state,
            ]).pipe(
              Effect.flatMap(([vendor, runtime]) => {
                if (vendor.phase !== "idle" && !isTerminal(vendor)) return vendorStart;
                if (runtime.canRemove) return managed.start();
                return compatiblePath.pipe(
                  Effect.orElseSucceed(() => null),
                  Effect.flatMap((executable) =>
                    executable === null ? vendorStart : managed.start(),
                  ),
                );
              }),
            ),
      // The vendor service refuses only ids it does not own (running or current).
      cancel: (operationId) =>
        vendorInstallation.cancel("antigravity", operationId).pipe(
          Effect.catchTags({
            VendorCliInstallationError: () => antigravityInstallation.cancel(operationId),
          }),
        ),
      state: Effect.all([
        vendorInstallation.state("antigravity"),
        antigravityInstallation.state,
      ]).pipe(Effect.map(([vendor, runtime]) => (vendor.phase === "idle" ? runtime : vendor))),
      // The vendor operation is the newest news until the managed state changes and sets it to idle.
      changes: Stream.zipLatest(
        vendorInstallation.changes("antigravity"),
        antigravityInstallation.changes,
      ).pipe(Stream.map(([vendor, runtime]) => (vendor.phase === "idle" ? runtime : vendor))),
    };
  };

  const requireRoute = Effect.fn("ProviderInstallation.requireRoute")(function* (
    instanceId: ProviderInstanceId,
    operation: string,
    refuseCustomExecutable = false,
  ) {
    const instance = yield* instances.getInstance(instanceId);
    const driver = instance?.driverKind;
    const installer = driver ? installerRegistry.get(driver) : undefined;
    if (
      !driver ||
      (driver !== ANTIGRAVITY && driver !== CODEX && driver !== CLAUDE && !installer)
    ) {
      return yield* new ProviderSetupError({
        instanceId,
        operation,
        detail: "Installation is not available for this provider instance.",
      });
    }
    const currentSettings = yield* readSettings(instanceId, operation);
    const entries = deriveProviderInstanceConfigMap(currentSettings);
    const entry = entries[instanceId];
    const invalidConfig = () =>
      new ProviderSetupError({
        instanceId,
        operation,
        detail: "The provider instance configuration is invalid.",
      });
    const customExecutable = () =>
      new ProviderSetupError({
        instanceId,
        operation,
        detail:
          "This instance uses a custom executable. Clear its binary path to manage installation in T3 Code.",
      });
    // The vendor scripts install into these folders, so their verify step must look there too.
    const env = yield* withVendorCliInstallPath(
      yield* mergeProviderInstanceEnvironment(entry?.environment),
    );
    if (driver === CODEX) {
      const config = yield* decodeCodexSettings(entry?.config ?? {}).pipe(
        Effect.mapError(invalidConfig),
      );
      const binaryPath = config.binaryPath.trim();
      if (refuseCustomExecutable && binaryPath && binaryPath !== "codex") {
        return yield* customExecutable();
      }
      // Managed setup keeps T3's private download; any other Codex uses OpenAI's script.
      return config.setupMode === "managed"
        ? { driver, route: managedRoute(codexInstaller), currentSettings }
        : { driver, route: codexExistingRoute(env), currentSettings };
    }
    if (driver === CLAUDE) {
      const config = yield* decodeClaudeSettings(entry?.config ?? {}).pipe(
        Effect.mapError(invalidConfig),
      );
      const binaryPath = config.binaryPath.trim();
      if (refuseCustomExecutable && binaryPath && binaryPath !== "claude") {
        return yield* customExecutable();
      }
      return Option.isSome(claudeInstallation)
        ? { driver, route: claudeRoute(env, claudeInstallation.value), currentSettings }
        : { driver, route: vendorRoute("claudeAgent", env), currentSettings };
    }
    if (driver === ANTIGRAVITY) {
      const config = yield* decodeAntigravitySettings(entry?.config ?? {}).pipe(
        Effect.mapError(invalidConfig),
      );
      if (refuseCustomExecutable && config.binaryPath) return yield* customExecutable();
      return { driver, route: antigravityRoute(env), currentSettings };
    }
    const rawConfig = entry?.config;
    if (installer!.validateManagedConfig) {
      const validationError = installer!.validateManagedConfig(rawConfig);
      if (validationError !== null) {
        return yield* new ProviderSetupError({
          instanceId,
          operation,
          detail: validationError,
        });
      }
    }
    if (refuseCustomExecutable && hasBinaryPath(rawConfig)) {
      const configuredBinary = rawConfig.binaryPath.trim();
      if (configuredBinary.length > 0 && configuredBinary !== installer!.defaultBinaryName) {
        return yield* customExecutable();
      }
    }
    return { driver, route: managedRoute(installer!), currentSettings };
  });

  const failure = (instanceId: ProviderInstanceId) => (error: InstallationError) =>
    new ProviderSetupError({ instanceId, operation: error.operation, detail: error.detail });

  // Every instance without a custom executable runs the one managed runtime, so an install
  // replaces the runtime behind all of their model lists, not only the instance that asked.
  const checkManagedRuntimeInstances = Effect.fn(
    "ProviderInstallation.checkManagedRuntimeInstances",
  )(function* (installer: ManagedHarnessInstaller) {
    const entries = deriveProviderInstanceConfigMap(yield* settings.getSettings);
    for (const instance of yield* instances.listInstances) {
      if (
        instance.driverKind !== installer.driver ||
        !instance.enabled ||
        !instance.refreshModels
      ) {
        continue;
      }
      const rawConfig = entries[instance.instanceId]?.config;
      const configuredBinary = hasBinaryPath(rawConfig) ? rawConfig.binaryPath.trim() : "";
      if (configuredBinary.length > 0 && configuredBinary !== installer.defaultBinaryName) {
        continue;
      }
      yield* instance.refreshModels().pipe(Effect.ignore({ log: true }));
      yield* providers.refreshInstance(instance.instanceId);
    }
  });

  const refreshDriverInstances = Effect.fn("ProviderInstallation.refreshDriverInstances")(
    function* (driver: ProviderDriverKind) {
      const all = yield* instances.listInstances;
      yield* Effect.forEach(
        all.filter((instance) => instance.driverKind === driver),
        (instance) => providers.refreshInstance(instance.instanceId),
        { discard: true },
      );
    },
  );

  const succeededOnce = (changes: Stream.Stream<ProviderInstallState>) =>
    changes.pipe(
      Stream.filter((state) => state.operationId !== null && state.phase === "succeeded"),
      Stream.changesWith((previous, next) => previous.operationId === next.operationId),
    );

  // Watched for the server's lifetime: the provider update flow starts installs too, and one
  // can finish while every client is disconnected. An operation is checked once.
  for (const installer of listInstallers) {
    if (!installer.refreshModelsOnInstall) continue;
    yield* installer.changes.pipe(
      succeededOnce,
      Stream.runForEach(() =>
        checkManagedRuntimeInstances(installer).pipe(Effect.ignore({ log: true })),
      ),
      Effect.forkIn(scope),
    );
  }
  // A vendor script finished: re-probe so instances report the new CLI without a restart. A
  // managed fallback for Antigravity is already covered by the watch above.
  yield* vendorInstallation.changes("antigravity").pipe(
    succeededOnce,
    Stream.filter((state) => state.source === "local"),
    Stream.runForEach(() =>
      checkManagedRuntimeInstances(antigravityInstaller).pipe(Effect.ignore({ log: true })),
    ),
    Effect.forkIn(scope),
  );
  for (const [vendorDriver, driver] of [
    ["claudeAgent", CLAUDE],
    ["codex", CODEX],
  ] as const) {
    yield* vendorInstallation.changes(vendorDriver).pipe(
      succeededOnce,
      Stream.runForEach(() => refreshDriverInstances(driver).pipe(Effect.ignore({ log: true }))),
      Effect.forkIn(scope),
    );
  }

  const start = Effect.fn("ProviderInstallation.start")(function* (
    input: ProviderInstallStartInput,
  ) {
    const { route, driver, currentSettings } = yield* requireRoute(
      input.instanceId,
      "install",
      true,
    );
    const requestedVersion = input.version ?? currentSettings.managedHarnessVersions[driver];
    const nextState = yield* route
      .start(requestedVersion ? { version: requestedVersion } : undefined)
      .pipe(Effect.mapError(failure(input.instanceId)));
    return enrichInstallState(nextState, currentSettings);
  });

  const cancel = Effect.fn("ProviderInstallation.cancel")(function* (
    input: ProviderInstallCancelInput,
  ) {
    const { route, currentSettings } = yield* requireRoute(input.instanceId, "cancel-install");
    const nextState = yield* route
      .cancel(input.operationId)
      .pipe(Effect.mapError(failure(input.instanceId)));
    return enrichInstallState(nextState, currentSettings);
  });

  const checkForUpdates = Effect.fn("ProviderInstallation.checkForUpdates")(function* (
    input: ProviderSetupInput,
  ) {
    const { route, currentSettings } = yield* requireRoute(input.instanceId, "check-updates");
    yield* route.checkForUpdate;
    const nextState = yield* route.state;
    return enrichInstallState(nextState, currentSettings);
  });

  // Watching an installation is when its owner can act on an update, so the
  // lookup runs then, in the background, unless update checks are off.
  const subscribe = (input: ProviderSetupInput) =>
    Stream.unwrap(
      requireRoute(input.instanceId, "observe-install").pipe(
        Effect.tap(({ route, currentSettings }) =>
          currentSettings.enableProviderUpdateChecks
            ? Effect.forkDetach(route.checkForUpdate)
            : Effect.void,
        ),
        Effect.map(({ route }) =>
          route.changes.pipe(
            Stream.mapEffect((installState) =>
              settings.getSettings.pipe(
                Effect.map((current) => enrichInstallState(installState, current)),
                Effect.orElseSucceed(() => installState),
              ),
            ),
          ),
        ),
      ),
    );

  const remove = Effect.fn("ProviderInstallation.remove")(function* (input: ProviderSetupInput) {
    const { route, driver, currentSettings } = yield* requireRoute(
      input.instanceId,
      "remove-install",
      true,
    );
    if (!route.remove) {
      return yield* new ProviderSetupError({
        instanceId: input.instanceId,
        operation: "remove-install",
        detail:
          "T3 Code did not install this CLI, so it cannot remove it. Use the vendor's uninstall steps.",
      });
    }
    const entries = deriveProviderInstanceConfigMap(currentSettings);
    const protectedPaths = yield* Effect.forEach(
      Object.values(entries),
      Effect.fnUntraced(function* (entry) {
        if (!hasBinaryPath(entry.config) || !entry.config.binaryPath.trim()) {
          return [];
        }
        const binaryPath = entry.config.binaryPath.trim();
        const resolved = yield* resolveCommandPath(binaryPath, {
          env: yield* mergeProviderInstanceEnvironment(entry.environment),
        }).pipe(
          Effect.provideService(FileSystem.FileSystem, fileSystem),
          Effect.provideService(Path.Path, path),
        );
        return resolved === null ? [binaryPath] : [binaryPath, resolved];
      }),
    );
    const state = yield* route
      .remove(protectedPaths.flat())
      .pipe(Effect.mapError(failure(input.instanceId)));
    yield* refreshDriverInstances(driver);
    return enrichInstallState(state, currentSettings);
  });

  const getInstaller = Effect.fn("ProviderInstallation.getInstaller")(function* (
    driver: ProviderDriverKind,
  ) {
    return yield* Effect.sync(() => installerRegistry.get(driver));
  });

  return ProviderInstallation.of({
    start,
    cancel,
    subscribe,
    remove,
    checkForUpdates,
    listInstallers: Effect.succeed(listInstallers),
    getInstaller,
  });
});

export const layer = Layer.effect(ProviderInstallation, make());
