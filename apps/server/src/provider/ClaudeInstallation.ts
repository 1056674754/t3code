// @effect-diagnostics nodeBuiltinImport:off - Effect has no incremental digest or SDK package resolution.
import { ProviderDriverKind, type ProviderInstallState } from "@t3tools/contracts";
import { compareSemverVersions } from "@t3tools/shared/semver";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { resolveCommandPath, resolveSpawnCommand } from "@t3tools/shared/shell";
import * as Cause from "effect/Cause";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";
import { HttpClient, HttpClientRequest, HttpClientResponse } from "effect/http";
import { ChildProcess, ChildProcessSpawner } from "effect/process";
import * as NodeCrypto from "node:crypto";
import * as NodeModule from "node:module";

import * as ServerConfig from "../config.ts";
import type {
  ManagedHarnessInstaller,
  ManagedHarnessStartOptions,
} from "./ManagedHarnessInstaller.ts";

const DRIVER = ProviderDriverKind.make("claudeAgent");
const CLAUDE_NATIVE_RELEASES_BASE = "https://downloads.claude.ai/claude-code-releases";
const UPDATE_CHECK_INTERVAL_MS = 60 * 60_000;
const UPDATE_CHECK_TIMEOUT = "15 seconds";
const MAX_DOWNLOAD_BYTES = 512 * 1024 * 1024;
const RECORD_MAX_BYTES = 8 * 1024;

const Version = Schema.String.check(Schema.isPattern(/^\d+\.\d+\.\d+(?:-[a-zA-Z0-9.-]+)?$/u));
const ActiveRelease = Schema.Struct({ version: Version });
const InstalledRelease = Schema.Struct({
  version: Version,
  target: Schema.String,
  sha256: Schema.String,
});
const ClaudePlatformRelease = Schema.Struct({
  checksum: Schema.optional(Schema.String),
  size: Schema.optional(Schema.Number),
  binary: Schema.optional(Schema.String),
});
const ClaudeReleaseManifest = Schema.Struct({
  version: Schema.optional(Schema.String),
  platforms: Schema.Record(Schema.String, ClaudePlatformRelease),
});

const decodeVersion = Schema.decodeUnknownEffect(Version);
const decodeSdkPackageVersion = Schema.decodeOption(
  Schema.fromJsonString(Schema.Struct({ version: Version })),
);
const decodeReleaseManifest = Schema.decodeUnknownEffect(ClaudeReleaseManifest);
const encodeActive = Schema.encodeEffect(Schema.fromJsonString(ActiveRelease));
const encodeInstalled = Schema.encodeEffect(Schema.fromJsonString(InstalledRelease));

class ClaudeInstallationError extends Schema.TaggedError<ClaudeInstallationError>()(
  "ClaudeInstallationError",
  {
    operation: Schema.String,
    detail: Schema.String,
    cause: Schema.optional(Schema.Defect()),
  },
) {
  override get message() {
    return this.detail;
  }
}

const isInstallationError = Schema.is(ClaudeInstallationError);
const installationError = (operation: string, detail: string, cause?: unknown) =>
  new ClaudeInstallationError({ operation, detail, ...(cause === undefined ? {} : { cause }) });
const wrapFailure = (operation: string, detail: string) => (cause: unknown) =>
  isInstallationError(cause) ? cause : installationError(operation, detail, cause);

export interface ClaudeExecutable {
  readonly executablePath: string;
  readonly source: "managed" | "local";
  readonly version: string;
  readonly managedVersionDirectory: string | null;
}

export interface ClaudeInstallationService extends ManagedHarnessInstaller {
  readonly resolve: () => Effect.Effect<ClaudeExecutable, ClaudeInstallationError>;
  readonly acquire: () => Effect.Effect<ClaudeExecutable, ClaudeInstallationError, Scope.Scope>;
  readonly start: (
    options?: ManagedHarnessStartOptions,
  ) => Effect.Effect<ProviderInstallState, ClaudeInstallationError>;
  readonly cancel: (
    operationId: string,
  ) => Effect.Effect<ProviderInstallState, ClaudeInstallationError>;
  readonly remove: (
    protectedBinaryPaths?: ReadonlyArray<string>,
  ) => Effect.Effect<void, ClaudeInstallationError>;
}

export class ClaudeInstallation extends Context.Service<
  ClaudeInstallation,
  ClaudeInstallationService
>()("t3/provider/ClaudeInstallation") {
  static readonly layer = Layer.effect(
    ClaudeInstallation,
    Effect.gen(function* () {
      const config = yield* ServerConfig.ServerConfig;
      return yield* makeClaudeInstallation({ baseDir: config.baseDir });
    }),
  );
}

export interface ClaudeInstallationOptions {
  readonly baseDir: string;
}

function isRunning(state: ProviderInstallState): boolean {
  return (
    state.phase === "downloading" || state.phase === "extracting" || state.phase === "verifying"
  );
}

function uniqueSortedVersions(versions: ReadonlyArray<string | null | undefined>): string[] {
  const unique = new Set<string>();
  for (const version of versions) {
    if (version && version.trim().length > 0) unique.add(version.trim());
  }
  return [...unique].toSorted((left, right) => compareSemverVersions(right, left));
}

function claudePlatformTarget(
  platform: NodeJS.Platform,
  arch: string,
  musl: boolean,
): string | null {
  if (platform === "darwin" && (arch === "arm64" || arch === "x64")) {
    return `darwin-${arch}`;
  }
  if (platform === "linux" && (arch === "arm64" || arch === "x64")) {
    return musl ? `linux-${arch}-musl` : `linux-${arch}`;
  }
  if (platform === "win32" && (arch === "arm64" || arch === "x64")) {
    return `win32-${arch}`;
  }
  return null;
}

const makeClaudeInstallation = Effect.fn("makeClaudeInstallation")(function* (
  options: ClaudeInstallationOptions,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const random = yield* SecureRandom.SecureRandom;
  const http = yield* HttpClient.HttpClient;
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const serviceScope = yield* Effect.scope;
  const platform = yield* HostProcess.Platform;
  const arch = yield* HostProcess.Architecture;
  const environment = yield* HostProcess.Environment;

  const isMusl =
    platform === "linux" &&
    (yield* fs
      .exists(arch === "arm64" ? "/lib/libc.musl-aarch64.so.1" : "/lib/libc.musl-x86_64.so.1")
      .pipe(Effect.orElseSucceed(() => false)));
  const target = claudePlatformTarget(platform, arch, isMusl);
  const managedDirectory = path.join(options.baseDir, "tools", "claude");
  const activePath = path.join(managedDirectory, "active.json");
  const executableName = platform === "win32" ? "claude.exe" : "claude";
  const gate = yield* Semaphore.make(1);
  const updateCheckGate = yield* Semaphore.make(1);
  const leases = new Map<string, number>();
  let running: { readonly operationId: string; readonly fiber: Fiber.Fiber<void> } | undefined;
  let latestVersion: string | null = null;
  let stableVersion: string | null = null;
  let lastUpdateCheckAt: number | null = null;
  const discoveredVersions = new Set<string>();

  const state = yield* SubscriptionRef.make<ProviderInstallState>({
    driver: DRIVER,
    operationId: null,
    phase: "idle",
    downloadedBytes: 0,
    totalBytes: null,
    version: null,
    installedVersion: null,
    latestVersion: null,
    availableVersions: [],
    executablePath: null,
    source: null,
    canRemove: false,
    message: null,
  });

  const readRecord = Effect.fn("ClaudeInstallation.readRecord")(function* <A>(
    filePath: string,
    schema: Schema.Codec<A>,
  ) {
    const info = yield* fs.stat(filePath);
    if (info.type !== "File" || Number(info.size) > RECORD_MAX_BYTES) {
      return yield* installationError(
        "resolve",
        "The managed Claude Code installation record is invalid. Reinstall Claude Code.",
      );
    }
    return yield* Schema.decodeEffect(Schema.fromJsonString(schema))(
      yield* fs.readFileString(filePath),
    );
  });

  const runCommand = Effect.fn("ClaudeInstallation.runCommand")(function* (
    command: string,
    args: ReadonlyArray<string>,
  ) {
    const resolved = yield* resolveSpawnCommand(command, args, { env: environment }).pipe(
      Effect.provideService(HostProcess.Platform, platform),
    );
    const child = yield* spawner.spawn(
      ChildProcess.make(resolved.command, resolved.args, {
        env: environment,
        shell: resolved.shell,
      }),
    );
    const [stdout, , exitCode] = yield* Effect.all(
      [
        child.stdout.pipe(Stream.decodeText(), Stream.mkString),
        child.stderr.pipe(Stream.runDrain),
        child.exitCode,
      ],
      { concurrency: "unbounded" },
    );
    if (exitCode !== 0) {
      return yield* installationError("verify", "Could not run the downloaded Claude Code binary.");
    }
    return stdout;
  }, Effect.scoped);

  const completedRelease = Effect.fn("ClaudeInstallation.completedRelease")(function* (
    version: string,
  ) {
    yield* decodeVersion(version);
    const directory = path.join(managedDirectory, version);
    const record = yield* readRecord(
      path.join(directory, ".install-complete.json"),
      InstalledRelease,
    );
    if (record.version !== version) {
      return yield* installationError(
        "resolve",
        "The managed Claude Code installation record has the wrong version.",
      );
    }
    const executablePath = path.join(directory, executableName);
    const info = yield* fs.stat(executablePath);
    if (
      info.type !== "File" ||
      Number(info.size) === 0 ||
      (platform !== "win32" && (info.mode & 0o111) === 0)
    ) {
      return yield* installationError(
        "verify",
        "The managed Claude Code binary is missing or not executable. Reinstall Claude Code.",
      );
    }
    return {
      executablePath,
      source: "managed",
      version,
      managedVersionDirectory: directory,
    } satisfies ClaudeExecutable;
  });

  const refreshAvailableVersions = (installedVersion: string | null) => {
    if (installedVersion) discoveredVersions.add(installedVersion);
    if (latestVersion) discoveredVersions.add(latestVersion);
    if (stableVersion) discoveredVersions.add(stableVersion);
    return uniqueSortedVersions([
      ...discoveredVersions,
      installedVersion,
      latestVersion,
      stableVersion,
    ]);
  };

  const fetchReleaseChannel = (channel: "latest" | "stable") =>
    http.execute(HttpClientRequest.get(`${CLAUDE_NATIVE_RELEASES_BASE}/${channel}`)).pipe(
      Effect.flatMap(HttpClientResponse.filterStatusOk),
      Effect.flatMap((response) => response.text),
      Effect.map((text) => text.trim()),
      Effect.flatMap(decodeVersion),
      Effect.timeout(UPDATE_CHECK_TIMEOUT),
      Effect.orElseSucceed(() => null),
    );

  const checkForUpdate = updateCheckGate
    .withPermitsIfAvailable(1)(
      Effect.gen(function* () {
        const now = yield* Clock.currentTimeMillis;
        if (lastUpdateCheckAt === null || now - lastUpdateCheckAt >= UPDATE_CHECK_INTERVAL_MS) {
          lastUpdateCheckAt = now;
          const [fetchedLatest, fetchedStable] = yield* Effect.all(
            [fetchReleaseChannel("latest"), fetchReleaseChannel("stable")],
            { concurrency: "unbounded" },
          );
          if (fetchedLatest !== null) {
            latestVersion = fetchedLatest;
            discoveredVersions.add(fetchedLatest);
          }
          if (fetchedStable !== null) {
            stableVersion = fetchedStable;
            discoveredVersions.add(fetchedStable);
          }
        }
        yield* SubscriptionRef.update(state, (current) =>
          isRunning(current)
            ? current
            : {
                ...current,
                version: latestVersion ?? current.installedVersion,
                latestVersion,
                availableVersions: refreshAvailableVersions(current.installedVersion),
              },
        );
      }),
    )
    .pipe(Effect.ignore);

  const resolveSdkBundledBinary = Effect.fn("ClaudeInstallation.resolveSdkBundledBinary")(
    function* () {
      const sdkEntry = yield* Effect.try({
        try: () => {
          const req = NodeModule.createRequire(import.meta.url);
          return req.resolve("@anthropic-ai/claude-agent-sdk/package.json");
        },
        catch: (cause) =>
          installationError("resolve", "Could not resolve @anthropic-ai/claude-agent-sdk.", cause),
      }).pipe(Effect.option);
      if (Option.isNone(sdkEntry)) return null;
      const sdkDir = path.dirname(sdkEntry.value);
      const pkgText = yield* fs.readFileString(sdkEntry.value).pipe(Effect.option);
      const pkgVersion = Option.isSome(pkgText)
        ? (Option.getOrNull(decodeSdkPackageVersion(pkgText.value))?.version ?? null)
        : null;
      const candidates = [path.join(sdkDir, "bin", executableName), path.join(sdkDir, "cli.js")];
      for (const candidate of candidates) {
        const info = yield* fs.stat(candidate).pipe(Effect.option);
        if (Option.isSome(info) && info.value.type === "File" && Number(info.value.size) > 0) {
          return {
            executablePath: candidate,
            source: "local" as const,
            version: pkgVersion ?? "0.0.0",
            managedVersionDirectory: null,
          } satisfies ClaudeExecutable;
        }
      }
      return null;
    },
    Effect.orElseSucceed(() => null),
  );

  const resolveLocal = Effect.fn("ClaudeInstallation.resolveLocal")(
    function* () {
      const executablePath = yield* resolveCommandPath("claude", { env: environment }).pipe(
        Effect.provideService(HostProcess.Platform, platform),
        Effect.provideService(FileSystem.FileSystem, fs),
        Effect.provideService(Path.Path, path),
      );
      if (executablePath !== null) {
        const realExecutable = yield* fs.realPath(executablePath);
        const realManaged = yield* fs.realPath(managedDirectory).pipe(Effect.option);
        if (
          !realExecutable.startsWith(
            `${Option.getOrElse(realManaged, () => managedDirectory)}${path.sep}`,
          )
        ) {
          const output = yield* runCommand(executablePath, ["--version"]).pipe(
            Effect.timeout("5 seconds"),
            Effect.orElseSucceed(() => ""),
          );
          const version = output.trim().match(/(\d+\.\d+\.\d+(?:-[a-zA-Z0-9.-]+)?)/u)?.[1];
          if (version) {
            return {
              executablePath,
              source: "local",
              version,
              managedVersionDirectory: null,
            } satisfies ClaudeExecutable;
          }
        }
      }
      return yield* resolveSdkBundledBinary();
    },
    Effect.orElseSucceed(() => null),
  );

  const resolveManaged = Effect.fn("ClaudeInstallation.resolveManaged")(
    function* () {
      const active = yield* readRecord(activePath, ActiveRelease);
      return yield* completedRelease(active.version);
    },
    Effect.mapError(
      wrapFailure("resolve", "Claude Code is not installed in T3 Code. Install it to continue."),
    ),
  );

  const resolve = Effect.fn("ClaudeInstallation.resolve")(function* () {
    const managed = yield* resolveManaged().pipe(Effect.option);
    if (Option.isSome(managed)) return managed.value;
    const local = yield* resolveLocal();
    if (local !== null) return local;
    return yield* resolveManaged();
  });

  const acquire = Effect.fn("ClaudeInstallation.acquire")(function* () {
    return yield* Effect.acquireRelease(
      gate.withPermit(
        resolve().pipe(
          Effect.tap((executable) =>
            Effect.sync(() => {
              const key = executable.managedVersionDirectory ?? executable.executablePath;
              leases.set(key, (leases.get(key) ?? 0) + 1);
            }),
          ),
        ),
      ),
      (executable) =>
        Effect.sync(() => {
          const key = executable.managedVersionDirectory ?? executable.executablePath;
          const remaining = (leases.get(key) ?? 1) - 1;
          if (remaining > 0) leases.set(key, remaining);
          else leases.delete(key);
        }),
    );
  });

  const pruneInactiveReleases = Effect.gen(function* () {
    const active = yield* readRecord(activePath, ActiveRelease);
    for (const entry of yield* fs.readDirectory(managedDirectory)) {
      if (
        entry === active.version ||
        Option.isNone(yield* decodeVersion(entry).pipe(Effect.option))
      ) {
        continue;
      }
      const directory = path.join(managedDirectory, entry);
      if (leases.has(directory)) continue;
      yield* fs.remove(directory, { recursive: true, force: true }).pipe(Effect.ignore);
    }
  }).pipe(gate.withPermitsIfAvailable(1), Effect.ignore);

  const installVersion = Effect.fn("ClaudeInstallation.installVersion")(
    function* (version: string) {
      if (target === null) {
        return yield* installationError(
          "install",
          `Claude Code does not publish a native managed binary for ${platform}-${arch}.`,
        );
      }
      yield* decodeVersion(version);
      yield* fs.makeDirectory(managedDirectory, { recursive: true });
      yield* SubscriptionRef.update(state, (current) => ({ ...current, canRemove: true }));

      const destination = path.join(managedDirectory, version);
      const activate = Effect.fn("ClaudeInstallation.activate")(
        function* () {
          const executable = yield* completedRelease(version);
          const temporary = yield* fs.makeTempDirectoryScoped({
            directory: managedDirectory,
            prefix: ".active-",
          });
          const pointer = path.join(temporary, "active.json");
          yield* fs.writeFileString(pointer, yield* encodeActive({ version }), {
            mode: 0o600,
            flag: "wx",
          });
          yield* fs.rename(pointer, activePath);
          yield* pruneInactiveReleases;
          discoveredVersions.add(version);
          yield* SubscriptionRef.update(state, (current): ProviderInstallState => ({
            ...current,
            phase: "succeeded",
            source: "managed",
            installedVersion: version,
            version: latestVersion ?? version,
            latestVersion: latestVersion ?? version,
            availableVersions: refreshAvailableVersions(version),
            executablePath: executable.executablePath,
            message: null,
          }));
        },
        Effect.scoped,
        Effect.uninterruptible,
      );

      if (yield* fs.exists(destination)) {
        const existing = yield* completedRelease(version);
        yield* runCommand(existing.executablePath, ["--version"]);
        yield* activate();
        return;
      }

      const manifestUrl = `${CLAUDE_NATIVE_RELEASES_BASE}/${version}/manifest.json`;
      const manifestResponse = yield* http
        .execute(HttpClientRequest.get(manifestUrl))
        .pipe(Effect.flatMap(HttpClientResponse.filterStatusOk));
      const manifest = yield* manifestResponse.json.pipe(Effect.flatMap(decodeReleaseManifest));
      const platformInfo = manifest.platforms[target];
      if (!platformInfo) {
        return yield* installationError(
          "download",
          `Claude Code v${version} does not include a binary for ${target}.`,
        );
      }
      const binaryName = platformInfo.binary?.trim() || executableName;
      const downloadUrl = `${CLAUDE_NATIVE_RELEASES_BASE}/${version}/${target}/${binaryName}`;
      const expectedChecksum = platformInfo.checksum?.trim().toLowerCase() || null;

      const response = yield* http
        .execute(HttpClientRequest.get(downloadUrl))
        .pipe(Effect.flatMap(HttpClientResponse.filterStatusOk));
      const contentLengthHeader = response.headers["content-length"];
      const parsedLength = contentLengthHeader
        ? Number.parseInt(contentLengthHeader, 10)
        : Number.NaN;
      const totalBytes =
        typeof platformInfo.size === "number" && platformInfo.size > 0
          ? platformInfo.size
          : Number.isFinite(parsedLength) && parsedLength > 0
            ? parsedLength
            : null;
      yield* SubscriptionRef.update(state, (current) => ({ ...current, totalBytes }));

      const staging = yield* fs.makeTempDirectoryScoped({
        directory: managedDirectory,
        prefix: ".install-",
      });
      const runtime = path.join(staging, "runtime");
      yield* fs.makeDirectory(runtime);
      const binaryPath = path.join(runtime, executableName);

      const hash = NodeCrypto.createHash("sha256");
      let downloadedBytes = 0;
      let lastProgressAt = yield* Clock.currentTimeMillis;

      yield* response.stream.pipe(
        Stream.tap((chunk) =>
          Effect.gen(function* () {
            downloadedBytes += chunk.byteLength;
            if (downloadedBytes > MAX_DOWNLOAD_BYTES) {
              return yield* installationError(
                "download",
                "The Claude Code download exceeded the maximum allowed release size.",
              );
            }
            hash.update(chunk);
            const now = yield* Clock.currentTimeMillis;
            if (now - lastProgressAt >= 250 || downloadedBytes === totalBytes) {
              lastProgressAt = now;
              yield* SubscriptionRef.update(state, (current) => ({ ...current, downloadedBytes }));
            }
          }),
        ),
        Stream.run(fs.sink(binaryPath, { flag: "wx", mode: 0o700 })),
        Effect.timeout("30 minutes"),
      );

      const digest = hash.digest("hex");
      if (expectedChecksum !== null && digest !== expectedChecksum) {
        return yield* installationError(
          "download",
          "The Claude Code download failed its SHA-256 verification check. Nothing was installed.",
        );
      }

      if (platform !== "win32") {
        yield* fs.chmod(binaryPath, 0o755);
      }

      yield* SubscriptionRef.update(state, (current): ProviderInstallState => ({
        ...current,
        phase: "verifying",
        message: "Verifying Claude Code.",
      }));

      const versionOutput = yield* runCommand(binaryPath, ["--version"]);
      const reportedVersion = versionOutput
        .trim()
        .match(/(\d+\.\d+\.\d+(?:-[a-zA-Z0-9.-]+)?)/u)?.[1];
      if (!reportedVersion) {
        return yield* installationError(
          "verify",
          "The downloaded Claude Code binary did not report a valid version.",
        );
      }

      yield* fs.writeFileString(
        path.join(runtime, ".install-complete.json"),
        yield* encodeInstalled({ version, target, sha256: digest }),
        { flag: "wx", mode: 0o600 },
      );
      yield* fs.rename(runtime, destination);
      yield* activate();
    },
    Effect.scoped,
    Effect.mapError(
      wrapFailure(
        "install",
        "Could not install Claude Code. Check your internet connection and disk space, then try again.",
      ),
    ),
  );

  const start = Effect.fn("ClaudeInstallation.start")(function* (
    startOptions?: ManagedHarnessStartOptions,
  ) {
    return yield* gate
      .withPermit(
        Effect.gen(function* () {
          const current = yield* SubscriptionRef.get(state);
          if (isRunning(current)) return current;
          if (target === null) {
            return yield* installationError(
              "start",
              `Claude Code does not publish a managed binary for ${platform}-${arch}.`,
            );
          }
          let targetVersion = startOptions?.version?.trim() || latestVersion;
          if (!targetVersion) {
            const fetched = yield* fetchReleaseChannel("latest");
            if (fetched) {
              latestVersion = fetched;
              discoveredVersions.add(fetched);
              targetVersion = fetched;
            }
          }
          if (!targetVersion) {
            return yield* installationError(
              "start",
              "Could not determine the latest Claude Code release from downloads.claude.ai.",
            );
          }
          yield* decodeVersion(targetVersion).pipe(
            Effect.mapError(() =>
              installationError(
                "start",
                `Invalid Claude Code version "${targetVersion}". Expected a semantic version like 2.1.0.`,
              ),
            ),
          );
          const operationId = yield* random.uuidV4();
          const next: ProviderInstallState = {
            ...current,
            operationId,
            phase: "downloading",
            downloadedBytes: 0,
            totalBytes: null,
            version: targetVersion,
            latestVersion: latestVersion ?? targetVersion,
            availableVersions: refreshAvailableVersions(current.installedVersion),
            message: `Downloading Claude Code v${targetVersion}.`,
          };
          yield* SubscriptionRef.set(state, next);
          const work = installVersion(targetVersion).pipe(
            Effect.onExit((exit) =>
              Exit.isFailure(exit)
                ? SubscriptionRef.update(state, (value): ProviderInstallState => {
                    if (value.operationId !== operationId || value.phase === "succeeded") {
                      return value;
                    }
                    const error = Cause.findErrorOption(exit.cause);
                    const cancelled = Cause.hasInterruptsOnly(exit.cause);
                    return {
                      ...value,
                      phase: cancelled ? "cancelled" : "failed",
                      message: cancelled
                        ? "Installation cancelled. The previous Claude Code runtime is unchanged."
                        : Option.isSome(error)
                          ? error.value.detail
                          : "Could not finish the Claude Code installation.",
                    };
                  })
                : Effect.void,
            ),
            Effect.ignoreCause,
            Effect.ensuring(
              Effect.sync(() => {
                if (running?.operationId === operationId) running = undefined;
              }),
            ),
          );
          const fiber = yield* Effect.forkIn(Effect.interruptible(work), serviceScope);
          running = { operationId, fiber };
          return next;
        }).pipe(Effect.uninterruptible),
      )
      .pipe(Effect.mapError(wrapFailure("start", "Could not start the Claude Code installation.")));
  });

  const cancel = Effect.fn("ClaudeInstallation.cancel")(function* (operationId: string) {
    return yield* gate.withPermit(
      Effect.gen(function* () {
        const current = yield* SubscriptionRef.get(state);
        if (current.operationId !== operationId) {
          return yield* installationError(
            "cancel",
            "This installation is no longer current. Refresh its status before cancelling.",
          );
        }
        if (running?.operationId === operationId && isRunning(current)) {
          yield* Fiber.interrupt(running.fiber);
        }
        return yield* SubscriptionRef.get(state);
      }),
    );
  });

  const remove = Effect.fn("ClaudeInstallation.remove")(
    function* (protectedBinaryPaths: ReadonlyArray<string> = []) {
      yield* gate.withPermit(
        Effect.gen(function* () {
          if (isRunning(yield* SubscriptionRef.get(state)) || leases.size > 0) {
            return yield* installationError(
              "remove",
              "Stop active Claude Code sessions before removing its managed runtime.",
            );
          }
          const realManaged = yield* fs.realPath(managedDirectory).pipe(Effect.option);
          if (Option.isSome(realManaged)) {
            for (const binary of protectedBinaryPaths) {
              const resolved = yield* fs.realPath(binary).pipe(Effect.option);
              const candidate = Option.getOrElse(resolved, () => path.resolve(binary));
              if (candidate.startsWith(`${realManaged.value}${path.sep}`)) {
                return yield* installationError(
                  "remove",
                  "A provider instance uses a custom path inside managed Claude Code. Clear that path before removing it.",
                );
              }
            }
          }
          yield* fs.remove(managedDirectory, { recursive: true, force: true });
          yield* SubscriptionRef.update(state, (current): ProviderInstallState => ({
            ...current,
            operationId: null,
            phase: "idle",
            downloadedBytes: 0,
            totalBytes: null,
            installedVersion: null,
            executablePath: null,
            source: null,
            canRemove: false,
            message: null,
          }));
        }).pipe(Effect.uninterruptible),
      );
    },
    Effect.mapError(wrapFailure("remove", "Could not remove the managed Claude Code runtime.")),
  );

  // Hydrate installed managed/local state on startup.
  yield* Effect.gen(function* () {
    const exists = yield* fs.exists(managedDirectory);
    yield* SubscriptionRef.update(state, (current) => ({ ...current, canRemove: exists }));
    if (yield* fs.exists(activePath)) {
      const active = yield* readRecord(activePath, ActiveRelease);
      const installed = yield* completedRelease(active.version);
      discoveredVersions.add(installed.version);
      yield* SubscriptionRef.update(state, (current): ProviderInstallState => ({
        ...current,
        installedVersion: installed.version,
        version: latestVersion ?? installed.version,
        availableVersions: refreshAvailableVersions(installed.version),
        executablePath: installed.executablePath,
        source: "managed",
      }));
      return;
    }
    const local = yield* resolveLocal();
    if (local !== null) {
      discoveredVersions.add(local.version);
      yield* SubscriptionRef.update(state, (current): ProviderInstallState => ({
        ...current,
        installedVersion: local.version,
        version: latestVersion ?? local.version,
        availableVersions: refreshAvailableVersions(local.version),
        executablePath: local.executablePath,
        source: "local",
      }));
    }
  }).pipe(Effect.ignore);

  return ClaudeInstallation.of({
    driver: DRIVER,
    managedDirectory,
    defaultBinaryName: "claude",
    resolve,
    acquire,
    start,
    cancel,
    state: SubscriptionRef.get(state),
    changes: SubscriptionRef.changes(state),
    checkForUpdate,
    remove,
  });
});
