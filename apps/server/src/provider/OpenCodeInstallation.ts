// @effect-diagnostics nodeBuiltinImport:off - Effect has no incremental digest.
import { ProviderDriverKind, type ProviderInstallState } from "@t3tools/contracts";
import { mergeProviderInstanceEnvironment } from "@t3tools/provider-core/server/instanceEnvironment";
import { expandHomePath } from "@t3tools/provider-core/server/pathExpansion";
import { cliArchiveTarCommand } from "@t3tools/shared/cliRelease";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { compareSemverVersions, parseSemver } from "@t3tools/shared/semver";
import { resolveCommandPath, resolveSpawnCommand } from "@t3tools/shared/shell";
import * as Cause from "effect/Cause";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Effect from "effect/Effect";
import * as Hex from "effect/encoding/Hex";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";
import { HttpClient, HttpClientRequest, HttpClientResponse } from "effect/http";
import { ChildProcess, ChildProcessSpawner } from "effect/process";
import * as NodeCrypto from "node:crypto";

import * as ServerConfig from "../config.ts";
import * as ServerSettings from "../serverSettings.ts";
import { deriveProviderInstanceConfigMap } from "./ProviderInstanceRegistryHydration.ts";

const DRIVER = ProviderDriverKind.make("opencode");
const STAGING_STALE_AFTER_MS = 24 * 60 * 60_000;
const UPDATE_CHECK_INTERVAL_MS = 60 * 60_000;
const UPDATE_CHECK_TIMEOUT = "20 seconds";
const VALIDATION_TIMEOUT = "30 seconds";
const MAX_ARCHIVE_BYTES = 512 * 1024 * 1024;
const LATEST_CLI_METADATA_URL = "https://opencode.ai/update/api/latest/cli/npm";
const NPM_REGISTRY_ORIGIN = "https://registry.npmjs.org";

const Version = Schema.String.check(Schema.isPattern(/^\d+\.\d+\.\d+(?:-[a-zA-Z0-9.-]+)?$/u));
const ReleaseDirectory = Schema.String.check(
  Schema.isPattern(/^\d+\.\d+\.\d+(?:-[a-zA-Z0-9.-]+)?$/u),
);
const ActiveRelease = Schema.Struct({
  version: Version,
  directory: Schema.optionalKey(ReleaseDirectory),
});
const hasBinaryPath = Schema.is(Schema.Struct({ binaryPath: Schema.String }));
const InstalledRelease = Schema.Struct({
  version: Version,
  target: Schema.String,
  digest: Schema.String,
});
const LatestCliMetadata = Schema.Struct({
  version: Version,
  package: Schema.optionalKey(Schema.String),
  metadata: Schema.optionalKey(
    Schema.Struct({
      package: Schema.optionalKey(Schema.String),
    }),
  ),
});
const NpmPackageVersionMetadata = Schema.Struct({
  version: Version,
  dist: Schema.Struct({
    tarball: Schema.String,
    integrity: Schema.optionalKey(Schema.String),
    shasum: Schema.optionalKey(Schema.String),
  }),
});

const decodeVersion = Schema.decodeUnknownEffect(Version);
const decodeReleaseDirectory = Schema.decodeUnknownEffect(ReleaseDirectory);
const decodeLatestCliMetadata = Schema.decodeUnknownEffect(LatestCliMetadata);
const decodeNpmPackageVersion = Schema.decodeUnknownEffect(NpmPackageVersionMetadata);
const encodeRecord = Schema.encodeEffect(Schema.fromJsonString(InstalledRelease));
const encodeActive = Schema.encodeEffect(Schema.fromJsonString(ActiveRelease));

interface OpenCodeReleaseAsset {
  readonly version: string;
  readonly target: string;
  readonly packageName: string;
  readonly url: string;
  readonly integrity: string | null;
  readonly shasum: string | null;
}

export class OpenCodeInstallationError extends Schema.TaggedError<OpenCodeInstallationError>()(
  "OpenCodeInstallationError",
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

const isInstallationError = Schema.is(OpenCodeInstallationError);
const installationError = (operation: string, detail: string, cause?: unknown) =>
  new OpenCodeInstallationError({
    operation,
    detail,
    ...(cause === undefined ? {} : { cause }),
  });
const wrapFailure = (operation: string, detail: string) => (cause: unknown) =>
  isInstallationError(cause) ? cause : installationError(operation, detail, cause);

interface OpenCodeInstallationService {
  readonly managedDirectory: string;
  readonly canInstall: boolean;
  readonly resolveBinaryPath: Effect.Effect<string | null>;
  readonly probeLocalGeneration: (env: NodeJS.ProcessEnv) => Effect.Effect<"v1" | "v2" | null>;
  readonly start: Effect.Effect<ProviderInstallState, OpenCodeInstallationError>;
  readonly cancel: (
    operationId: string,
  ) => Effect.Effect<ProviderInstallState, OpenCodeInstallationError>;
  readonly state: Effect.Effect<ProviderInstallState>;
  readonly changes: Stream.Stream<ProviderInstallState>;
  readonly checkForUpdate: Effect.Effect<void>;
  readonly remove: (
    protectedBinaryPaths?: ReadonlyArray<string>,
  ) => Effect.Effect<void, OpenCodeInstallationError>;
}

export class OpenCodeInstallation extends Context.Service<
  OpenCodeInstallation,
  OpenCodeInstallationService
>()("t3/provider/OpenCodeInstallation") {
  static readonly layer = Layer.effect(
    OpenCodeInstallation,
    Effect.gen(function* () {
      const config = yield* ServerConfig.ServerConfig;
      const settings = yield* ServerSettings.ServerSettingsService;
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const platform = yield* HostProcess.Platform;
      const environment = yield* HostProcess.Environment;
      const homeDirectory = yield* HostProcess.HomeDirectory;
      const protectedBinaryPaths = settings.getSettings.pipe(
        Effect.flatMap((current) =>
          Effect.forEach(
            Object.values(deriveProviderInstanceConfigMap(current)),
            Effect.fnUntraced(function* (entry) {
              if (!hasBinaryPath(entry.config) || !entry.config.binaryPath.trim()) {
                return [];
              }
              const rawBinaryPath = entry.config.binaryPath.trim();
              const binaryPath = expandHomePath(rawBinaryPath, homeDirectory);
              const resolved = yield* resolveCommandPath(binaryPath, {
                env: yield* mergeProviderInstanceEnvironment(entry.environment, environment).pipe(
                  Effect.provideService(HostProcess.Platform, platform),
                  Effect.provideService(HostProcess.HomeDirectory, homeDirectory),
                ),
              }).pipe(
                Effect.provideService(HostProcess.Platform, platform),
                Effect.provideService(FileSystem.FileSystem, fileSystem),
                Effect.provideService(Path.Path, path),
              );
              return [
                rawBinaryPath,
                ...(binaryPath !== rawBinaryPath ? [binaryPath] : []),
                ...(resolved === null ? [] : [resolved]),
              ];
            }),
          ),
        ),
        Effect.map((lists) => lists.flat()),
        Effect.mapError(wrapFailure("prune", "Could not read configured OpenCode binary paths.")),
      );
      return yield* makeOpenCodeInstallation({
        baseDir: config.baseDir,
        protectedBinaryPaths,
      });
    }),
  );
}

interface OpenCodeInstallationOptions {
  readonly baseDir: string;
  readonly protectedBinaryPaths?: Effect.Effect<ReadonlyArray<string>, OpenCodeInstallationError>;
  readonly resolveRelease?: () => Effect.Effect<
    OpenCodeReleaseAsset | null,
    OpenCodeInstallationError
  >;
  readonly validate?: (
    executablePath: string,
    expectedVersion: string,
  ) => Effect.Effect<void, OpenCodeInstallationError>;
}

const isRunning = (state: ProviderInstallState) =>
  state.phase === "downloading" || state.phase === "extracting" || state.phase === "verifying";

function resolveBaseOsArch(
  platform: NodeJS.Platform,
  arch: string,
): { readonly os: "darwin" | "linux" | "windows"; readonly arch: "x64" | "arm64" } | null {
  const os =
    platform === "darwin"
      ? "darwin"
      : platform === "linux"
        ? "linux"
        : platform === "win32"
          ? "windows"
          : null;
  const normalizedArch = arch === "x64" ? "x64" : arch === "arm64" ? "arm64" : null;
  if (os === null || normalizedArch === null) return null;
  return { os, arch: normalizedArch };
}

function parseVersionFromOutput(output: string): string | null {
  const match = /\b(\d+\.\d+\.\d+(?:-[a-zA-Z0-9.-]+)?)\b/u.exec(output.trim());
  return match?.[1] ?? null;
}

const makeOpenCodeInstallation = Effect.fn("makeOpenCodeInstallation")(function* (
  options: OpenCodeInstallationOptions,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const random = yield* SecureRandom.SecureRandom;
  const http = yield* HttpClient.HttpClient;
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const serviceScope = yield* Effect.scope;
  const platform = yield* HostProcess.Platform;
  const environment = yield* HostProcess.Environment;
  const arch = yield* HostProcess.Architecture;

  const basePlatform = resolveBaseOsArch(platform, arch);
  const canInstall = options.resolveRelease !== undefined || basePlatform !== null;
  const managedDirectory = path.join(options.baseDir, "tools", "opencode");
  const activePath = path.join(managedDirectory, "active.json");
  const executableName = platform === "win32" ? "opencode.exe" : "opencode";
  const gate = yield* Semaphore.make(1);
  const updateCheckGate = yield* Semaphore.make(1);
  let running: { readonly operationId: string; readonly fiber: Fiber.Fiber<void> } | undefined;
  let latestRelease: OpenCodeReleaseAsset | null = null;
  let latestCheckedAt: number | null = null;

  const state = yield* SubscriptionRef.make<ProviderInstallState>({
    driver: DRIVER,
    operationId: null,
    phase: "idle",
    downloadedBytes: 0,
    totalBytes: null,
    version: null,
    installedVersion: null,
    executablePath: null,
    canRemove: false,
    message: null,
  });

  const runCommand = Effect.fn("OpenCodeInstallation.runCommand")(function* (
    command: string,
    args: ReadonlyArray<string>,
    commandEnv?: NodeJS.ProcessEnv,
  ) {
    const resolved = yield* resolveSpawnCommand(
      command,
      args,
      commandEnv ? { env: commandEnv } : {},
    ).pipe(Effect.provideService(HostProcess.Platform, platform));
    const child = yield* spawner.spawn(
      ChildProcess.make(resolved.command, resolved.args, {
        shell: resolved.shell,
        ...(commandEnv ? { env: commandEnv, extendEnv: false } : {}),
      }),
    );
    const [output, , exitCode] = yield* Effect.all(
      [
        child.stdout.pipe(Stream.decodeText(), Stream.mkString),
        child.stderr.pipe(Stream.runDrain),
        child.exitCode,
      ],
      { concurrency: "unbounded" },
    );
    if (exitCode !== 0) {
      return yield* installationError(
        "verify",
        "Could not unpack or start the downloaded OpenCode package.",
      );
    }
    return output;
  }, Effect.scoped);

  const detectTarget = Effect.fn("OpenCodeInstallation.detectTarget")(function* () {
    if (basePlatform === null) return null;
    const { os, arch: targetArch } = basePlatform;
    let isMusl = false;
    if (os === "linux") {
      if (yield* fs.exists("/etc/alpine-release").pipe(Effect.orElseSucceed(() => false))) {
        isMusl = true;
      } else {
        const lddOutput = yield* runCommand("ldd", ["--version"]).pipe(
          Effect.timeout("3 seconds"),
          Effect.orElseSucceed(() => ""),
        );
        if (/musl/iu.test(lddOutput)) isMusl = true;
      }
    }
    let needsBaseline = false;
    if (targetArch === "x64") {
      if (os === "linux") {
        const cpuinfo = yield* fs
          .readFileString("/proc/cpuinfo")
          .pipe(Effect.orElseSucceed(() => ""));
        if (cpuinfo.length > 0 && !/\bavx2\b/iu.test(cpuinfo)) {
          needsBaseline = true;
        }
      } else if (os === "darwin") {
        const avx2 = yield* runCommand("sysctl", ["-n", "hw.optional.avx2_0"]).pipe(
          Effect.timeout("3 seconds"),
          Effect.orElseSucceed(() => "1"),
        );
        if (avx2.trim() !== "1") needsBaseline = true;
      }
    }
    let target = `${os}-${targetArch}`;
    if (needsBaseline) target = `${target}-baseline`;
    if (isMusl) target = `${target}-musl`;
    return target;
  });

  const lookupLatestRelease = Effect.fn("OpenCodeInstallation.lookupLatestRelease")(function* () {
    if (options.resolveRelease) return yield* options.resolveRelease();
    const target = yield* detectTarget();
    if (target === null) return null;
    const latestResp = yield* http
      .execute(HttpClientRequest.get(LATEST_CLI_METADATA_URL))
      .pipe(Effect.flatMap(HttpClientResponse.filterStatusOk));
    const metadata = yield* latestResp.json.pipe(Effect.flatMap(decodeLatestCliMetadata));
    const packageId = metadata.metadata?.package ?? metadata.package ?? "@opencode/cli";
    const packageScope = packageId.endsWith("/cli")
      ? packageId.slice(0, -"/cli".length)
      : "@opencode";
    const packageName = `${packageScope}/cli-${target}`;
    const registryUrl = `${NPM_REGISTRY_ORIGIN}/${encodeURIComponent(packageScope)}%2fcli-${target}/${metadata.version}`;
    const pkgResp = yield* http
      .execute(HttpClientRequest.get(registryUrl))
      .pipe(Effect.flatMap(HttpClientResponse.filterStatusOk));
    const pkg = yield* pkgResp.json.pipe(Effect.flatMap(decodeNpmPackageVersion));
    const tarballUrl = URL.parse(pkg.dist.tarball);
    if (tarballUrl === null || tarballUrl.origin !== NPM_REGISTRY_ORIGIN) {
      return yield* installationError(
        "resolve",
        "The OpenCode release metadata returned an unexpected package URL.",
      );
    }
    return {
      version: metadata.version,
      target,
      packageName,
      url: pkg.dist.tarball,
      integrity: pkg.dist.integrity ?? null,
      shasum: pkg.dist.shasum ?? null,
    } satisfies OpenCodeReleaseAsset;
  });

  const readRecord = Effect.fn("OpenCodeInstallation.readRecord")(function* <A>(
    file: string,
    schema: Schema.Codec<A>,
  ) {
    const info = yield* fs.stat(file);
    if (info.type !== "File" || Number(info.size) > 8192) {
      return yield* installationError(
        "resolve",
        "The managed OpenCode installation record is invalid. Reinstall OpenCode.",
      );
    }
    return yield* Schema.decodeEffect(Schema.fromJsonString(schema))(
      yield* fs.readFileString(file),
    );
  });

  const verifyBinaryFile = Effect.fn("OpenCodeInstallation.verifyBinaryFile")(function* (
    filePath: string,
  ) {
    const info = yield* fs.stat(filePath);
    if (
      info.type !== "File" ||
      Number(info.size) === 0 ||
      (platform !== "win32" && (info.mode & 0o111) === 0)
    ) {
      return yield* installationError(
        "verify",
        "The managed OpenCode executable is incomplete. Reinstall OpenCode.",
      );
    }
    return filePath;
  });

  const activeDirectoryName = (active: typeof ActiveRelease.Type) =>
    active.directory ?? active.version;

  const isInsideDirectory = (candidate: string, directory: string) =>
    platform === "win32"
      ? candidate.toLowerCase() === directory.toLowerCase() ||
        candidate.toLowerCase().startsWith(`${directory.toLowerCase()}${path.sep}`)
      : candidate === directory || candidate.startsWith(`${directory}${path.sep}`);

  const resolveCanonicalPaths = (paths: ReadonlyArray<string>) =>
    Effect.forEach(paths, (binary) =>
      fs.realPath(binary).pipe(Effect.orElseSucceed(() => path.resolve(binary))),
    );

  const completedRelease = Effect.fn("OpenCodeInstallation.completedRelease")(function* (
    version: string,
    directoryName: string = version,
  ) {
    yield* decodeVersion(version);
    yield* decodeReleaseDirectory(directoryName);
    const directory = path.join(managedDirectory, directoryName);
    const record = yield* readRecord(
      path.join(directory, ".install-complete.json"),
      InstalledRelease,
    );
    if (record.version !== version) {
      return yield* installationError(
        "resolve",
        "The managed OpenCode installation record has the wrong version.",
      );
    }
    const executablePath = yield* verifyBinaryFile(path.join(directory, "bin", executableName));
    return { executablePath, version, directoryName, directory, record };
  });

  const resolveManaged = Effect.fn("OpenCodeInstallation.resolveManaged")(function* () {
    let active = yield* readRecord(activePath, ActiveRelease);
    for (let attempt = 0; attempt < 3; attempt++) {
      const resolved = yield* Effect.exit(
        completedRelease(active.version, activeDirectoryName(active)),
      );
      if (Exit.isSuccess(resolved)) return resolved.value;
      if (Cause.hasInterrupts(resolved.cause)) {
        return yield* Effect.failCause(resolved.cause);
      }
      const latest = yield* readRecord(activePath, ActiveRelease).pipe(Effect.option);
      if (
        Option.isNone(latest) ||
        (latest.value.version === active.version &&
          activeDirectoryName(latest.value) === activeDirectoryName(active))
      ) {
        return yield* Effect.failCause(resolved.cause);
      }
      active = latest.value;
    }
    return yield* completedRelease(active.version, activeDirectoryName(active));
  });

  const probeLocalBinary = Effect.fn("OpenCodeInstallation.probeLocalBinary")(
    function* (env: NodeJS.ProcessEnv) {
      const executablePath = yield* resolveCommandPath("opencode", { env }).pipe(
        Effect.provideService(HostProcess.Platform, platform),
        Effect.provideService(FileSystem.FileSystem, fs),
        Effect.provideService(Path.Path, path),
      );
      if (executablePath === null) return null;
      const realExecutablePath = yield* fs.realPath(executablePath);
      const realManaged = yield* fs.realPath(managedDirectory).pipe(Effect.option);
      if (
        isInsideDirectory(
          realExecutablePath,
          Option.getOrElse(realManaged, () => managedDirectory),
        )
      ) {
        return null;
      }
      const output = yield* runCommand(executablePath, ["--version"], env).pipe(
        Effect.timeout("5 seconds"),
        Effect.orElseSucceed(() => ""),
      );
      const version = parseVersionFromOutput(output);
      if (version === null) return null;
      const major = parseSemver(version)?.major;
      if (major === undefined) return null;
      return {
        executablePath,
        version,
        generation: major >= 2 ? ("v2" as const) : ("v1" as const),
      };
    },
    Effect.orElseSucceed(() => null),
  );

  const probeLocalGeneration = (env: NodeJS.ProcessEnv) =>
    probeLocalBinary(env).pipe(Effect.map((probed) => probed?.generation ?? null));

  const resolveLocal = Effect.fn("OpenCodeInstallation.resolveLocal")(function* () {
    const probed = yield* probeLocalBinary(environment);
    if (probed === null || probed.generation !== "v2") return null;
    return { executablePath: probed.executablePath, version: probed.version };
  });

  // Return only T3's managed binary so the driver resolves `opencode` through each instance's PATH otherwise.
  const resolveBinaryPath: Effect.Effect<string | null> = resolveManaged().pipe(
    Effect.map((managed) => managed.executablePath),
    Effect.orElseSucceed(() => null),
  );

  const reuseLocal = Effect.fn("OpenCodeInstallation.reuseLocal")(function* () {
    const local = yield* resolveLocal();
    if (local === null) return false;
    yield* SubscriptionRef.update(
      state,
      (current) =>
        ({
          ...current,
          phase: "succeeded",
          source: "local",
          operationId: null,
          installedVersion: local.version,
          executablePath: local.executablePath,
          downloadedBytes: 0,
          totalBytes: null,
          message: null,
        }) satisfies ProviderInstallState,
    );
    return true;
  });

  const validate =
    options.validate ??
    Effect.fn("OpenCodeInstallation.validate")(
      function* (executablePath: string, expectedVersion: string) {
        const output = yield* runCommand(executablePath, ["--version"]).pipe(
          Effect.timeoutOrElse({
            duration: VALIDATION_TIMEOUT,
            orElse: () =>
              Effect.fail(
                installationError("verify", "OpenCode verification timed out. Retry installation."),
              ),
          }),
        );
        const reported = parseVersionFromOutput(output);
        if (reported === null || (parseSemver(reported)?.major ?? 0) < 2) {
          return yield* installationError(
            "verify",
            `The downloaded OpenCode binary did not report a valid OpenCode 2 version (expected ${expectedVersion}).`,
          );
        }
      },
      Effect.mapError(wrapFailure("verify", "The downloaded OpenCode binary could not start.")),
    );

  const pruneInactiveReleases = Effect.gen(function* () {
    const active = yield* readRecord(activePath, ActiveRelease);
    const activeDir = activeDirectoryName(active);
    const protectedBinaryPaths = options.protectedBinaryPaths
      ? yield* options.protectedBinaryPaths
      : [];
    const protectedCandidates =
      protectedBinaryPaths.length > 0 ? yield* resolveCanonicalPaths(protectedBinaryPaths) : [];
    for (const entry of yield* fs.readDirectory(managedDirectory)) {
      if (
        entry === activeDir ||
        Option.isNone(yield* decodeReleaseDirectory(entry).pipe(Effect.option))
      ) {
        continue;
      }
      const entryDirectory = path.join(managedDirectory, entry);
      const realEntryDirectory = yield* fs
        .realPath(entryDirectory)
        .pipe(Effect.orElseSucceed(() => path.resolve(entryDirectory)));
      if (
        protectedCandidates.some((candidate) => isInsideDirectory(candidate, realEntryDirectory))
      ) {
        continue;
      }
      yield* fs.remove(entryDirectory, { recursive: true, force: true }).pipe(Effect.ignore);
    }
  }).pipe(gate.withPermitsIfAvailable(1), Effect.ignore);

  const checkForUpdate = updateCheckGate
    .withPermitsIfAvailable(1)(
      Effect.gen(function* () {
        const now = yield* Clock.currentTimeMillis;
        if (latestCheckedAt === null || now - latestCheckedAt >= UPDATE_CHECK_INTERVAL_MS) {
          latestCheckedAt = now;
          latestRelease = yield* lookupLatestRelease().pipe(
            Effect.timeout(UPDATE_CHECK_TIMEOUT),
            Effect.orElseSucceed(() => latestRelease),
          );
        }
        yield* SubscriptionRef.update(state, (current) => {
          if (isRunning(current)) return current;
          const offered =
            latestRelease !== null &&
            (current.installedVersion === null ||
              compareSemverVersions(latestRelease.version, current.installedVersion) > 0)
              ? latestRelease.version
              : current.installedVersion;
          return { ...current, version: offered };
        });
      }),
    )
    .pipe(Effect.ignore);

  const install = Effect.fn("OpenCodeInstallation.install")(
    function* (release: OpenCodeReleaseAsset) {
      yield* decodeVersion(release.version);
      yield* fs.makeDirectory(managedDirectory, { recursive: true });
      yield* SubscriptionRef.update(state, (current) => ({ ...current, canRemove: true }));

      const expectedDigest = release.integrity ?? release.shasum ?? "";

      const activate = Effect.fn("OpenCodeInstallation.activate")(
        function* (directoryName: string) {
          const completed = yield* completedRelease(release.version, directoryName);
          const temporary = yield* fs.makeTempDirectoryScoped({
            directory: managedDirectory,
            prefix: ".active-",
          });
          const pointer = path.join(temporary, "active.json");
          yield* fs.writeFileString(
            pointer,
            yield* encodeActive(
              directoryName === release.version
                ? { version: release.version }
                : { version: release.version, directory: directoryName },
            ),
            {
              mode: 0o600,
              flag: "wx",
            },
          );
          yield* fs.rename(pointer, activePath);
          yield* pruneInactiveReleases;
          yield* SubscriptionRef.update(
            state,
            (current) =>
              ({
                ...current,
                phase: "succeeded",
                source: "managed",
                version: release.version,
                installedVersion: release.version,
                executablePath: completed.executablePath,
                message: null,
              }) satisfies ProviderInstallState,
          );
        },
        Effect.scoped,
        Effect.uninterruptible,
      );

      const currentActive = yield* readRecord(activePath, ActiveRelease).pipe(Effect.option);
      const reuseCandidates = new Set<string>([
        ...(Option.isSome(currentActive) && currentActive.value.version === release.version
          ? [activeDirectoryName(currentActive.value)]
          : []),
        release.version,
      ]);
      for (const candidateDir of reuseCandidates) {
        if (!(yield* fs.exists(path.join(managedDirectory, candidateDir)))) continue;
        const existing = yield* completedRelease(release.version, candidateDir).pipe(Effect.option);
        if (
          Option.isSome(existing) &&
          existing.value.record.target === release.target &&
          (expectedDigest === "" || existing.value.record.digest === expectedDigest)
        ) {
          const valid = yield* validate(existing.value.executablePath, release.version).pipe(
            Effect.as(true),
            Effect.orElseSucceed(() => false),
          );
          if (valid) {
            yield* activate(candidateDir);
            return;
          }
        }
      }

      const staging = yield* fs.makeTempDirectoryScoped({
        directory: managedDirectory,
        prefix: ".install-",
      });
      const archivePath = path.join(staging, "download.tgz");
      const extracted = path.join(staging, "extracted");
      const runtime = path.join(staging, "runtime");
      const runtimeBin = path.join(runtime, "bin");
      yield* fs.makeDirectory(extracted);
      yield* fs.makeDirectory(runtimeBin, { recursive: true });

      const integrityAlgorithm = release.integrity?.startsWith("sha512-")
        ? "sha512"
        : release.shasum
          ? "sha1"
          : null;
      const hash = integrityAlgorithm ? NodeCrypto.createHash(integrityAlgorithm) : null;

      let downloadedBytes = 0;
      let lastProgressAt = yield* Clock.currentTimeMillis;
      const response = yield* http
        .execute(HttpClientRequest.get(release.url))
        .pipe(Effect.flatMap(HttpClientResponse.filterStatusOk));
      const contentLengthHeader = response.headers["content-length"];
      const parsedTotal = contentLengthHeader
        ? Number.parseInt(contentLengthHeader, 10)
        : Number.NaN;
      const totalBytes = Number.isFinite(parsedTotal) && parsedTotal > 0 ? parsedTotal : null;
      if (totalBytes !== null) {
        yield* SubscriptionRef.update(state, (current) => ({ ...current, totalBytes }));
      }

      yield* response.stream.pipe(
        Stream.tap((chunk) =>
          Effect.gen(function* () {
            downloadedBytes += chunk.byteLength;
            if (downloadedBytes > MAX_ARCHIVE_BYTES) {
              return yield* installationError(
                "download",
                "The OpenCode download exceeded the maximum archive size.",
              );
            }
            hash?.update(chunk);
            const now = yield* Clock.currentTimeMillis;
            if (
              now - lastProgressAt >= 250 ||
              (totalBytes !== null && downloadedBytes === totalBytes)
            ) {
              lastProgressAt = now;
              yield* SubscriptionRef.update(state, (current) => ({ ...current, downloadedBytes }));
            }
          }),
        ),
        Stream.run(fs.sink(archivePath, { flag: "wx", mode: 0o600 })),
        Effect.timeout("45 minutes"),
        Effect.catchTags({
          TimeoutError: (cause) =>
            installationError(
              "download",
              "The OpenCode download timed out. Retry installation.",
              cause,
            ),
        }),
      );

      if (hash !== null) {
        if (integrityAlgorithm === "sha512" && release.integrity) {
          const computed = `sha512-${hash.digest("base64")}`;
          if (computed !== release.integrity) {
            return yield* installationError(
              "download",
              "The OpenCode download failed its integrity check. Nothing was installed.",
            );
          }
        } else if (integrityAlgorithm === "sha1" && release.shasum) {
          const computed = hash.digest("hex");
          if (computed !== release.shasum) {
            return yield* installationError(
              "download",
              "The OpenCode download failed its checksum verification. Nothing was installed.",
            );
          }
        }
      }

      yield* SubscriptionRef.update(
        state,
        (current) =>
          ({
            ...current,
            downloadedBytes,
            phase: "extracting",
            message: "Extracting OpenCode.",
          }) satisfies ProviderInstallState,
      );

      const tarCommand = cliArchiveTarCommand(platform, environment);
      const entries = (yield* runCommand(tarCommand, ["-tzf", archivePath]))
        .trim()
        .split(/\r?\n/u)
        .filter(Boolean);
      const types = (yield* runCommand(tarCommand, ["-tvzf", archivePath]))
        .trim()
        .split(/\r?\n/u)
        .filter(Boolean);
      if (
        entries.length === 0 ||
        entries.length > 10000 ||
        entries.length !== types.length ||
        types.some((line) => !["-", "d"].includes(line[0] ?? "")) ||
        entries.some((entry) => {
          const parts = entry.replace(/\/$/u, "").split("/");
          return (
            !entry ||
            entry.includes("\\") ||
            entry.startsWith("/") ||
            parts.some((part) => part === ".." || part === "." || part === "" || part.includes(":"))
          );
        })
      ) {
        return yield* installationError("extract", "The OpenCode archive contains unsafe entries.");
      }

      yield* runCommand(tarCommand, ["-xzf", archivePath, "-C", extracted]);

      yield* SubscriptionRef.update(
        state,
        (current) =>
          ({
            ...current,
            phase: "verifying",
            message: "Checking OpenCode.",
          }) satisfies ProviderInstallState,
      );

      const extractedBinary = path.join(extracted, "package", "bin", executableName);
      if (!(yield* fs.exists(extractedBinary))) {
        return yield* installationError(
          "extract",
          `The OpenCode archive did not contain package/bin/${executableName}.`,
        );
      }
      const targetBinary = path.join(runtimeBin, executableName);
      yield* fs.rename(extractedBinary, targetBinary);
      if (platform !== "win32") {
        yield* fs.chmod(targetBinary, 0o755);
      }
      yield* verifyBinaryFile(targetBinary);
      yield* validate(targetBinary, release.version);

      yield* fs.writeFileString(
        path.join(runtime, ".install-complete.json"),
        yield* encodeRecord({
          version: release.version,
          target: release.target,
          digest: expectedDigest,
        }),
        { flag: "wx", mode: 0o600 },
      );

      // Stage replacements into a fresh directory so an existing active release stays usable until activation.
      const defaultDestination = path.join(managedDirectory, release.version);
      const destinationName = (yield* fs.exists(defaultDestination))
        ? `${release.version}-${Hex.encode(yield* random.randomBytes(8))}`
        : release.version;
      const destination = path.join(managedDirectory, destinationName);

      const renameRuntime = fs.rename(runtime, destination);
      yield* platform === "win32"
        ? renameRuntime.pipe(Effect.retry({ times: 10, schedule: Schedule.spaced("100 millis") }))
        : renameRuntime;
      yield* activate(destinationName);
    },
    Effect.scoped,
    Effect.catchTags({
      HttpClientError: (cause) => {
        const httpStatus =
          cause.reason._tag === "StatusCodeError" ? cause.reason.response.status : undefined;
        return new OpenCodeInstallationError({
          operation: "download",
          detail:
            httpStatus === undefined
              ? "The OpenCode download was interrupted. Check your internet connection, then retry installation."
              : `The OpenCode download server returned HTTP ${httpStatus}. Try again later.`,
          cause,
        });
      },
    }),
    Effect.mapError(
      wrapFailure(
        "install",
        "Could not install OpenCode. Check disk space and directory access, then try again.",
      ),
    ),
  );

  const start = gate
    .withPermit(
      Effect.gen(function* () {
        const current = yield* SubscriptionRef.get(state);
        if (isRunning(current)) return current;
        if (!canInstall) {
          return yield* installationError(
            "start",
            `OpenCode does not publish a standalone binary for ${platform}-${arch}. Set a custom binary path or install manually.`,
          );
        }
        const operationId = yield* random.uuidV4();
        const next: ProviderInstallState = {
          ...current,
          operationId,
          phase: "downloading",
          downloadedBytes: 0,
          totalBytes: null,
          message: "Downloading OpenCode.",
        };
        yield* SubscriptionRef.set(state, next);

        const work = Effect.gen(function* () {
          const release = yield* lookupLatestRelease().pipe(
            Effect.mapError(
              wrapFailure("resolve", "Could not look up the latest OpenCode release."),
            ),
          );
          if (release === null) {
            return yield* installationError(
              "start",
              `OpenCode does not publish a standalone binary for ${platform}-${arch}.`,
            );
          }
          latestRelease = release;
          latestCheckedAt = yield* Clock.currentTimeMillis;
          yield* SubscriptionRef.update(state, (value) => ({
            ...value,
            version: release.version,
          }));
          yield* install(release);
        }).pipe(
          Effect.onExit((exit) =>
            Exit.isFailure(exit)
              ? SubscriptionRef.update(state, (value) => {
                  if (value.operationId !== operationId || value.phase === "succeeded") {
                    return value;
                  }
                  const error = Cause.findErrorOption(exit.cause);
                  const cancelled = Cause.hasInterruptsOnly(exit.cause);
                  return {
                    ...value,
                    phase: cancelled ? "cancelled" : "failed",
                    message: cancelled
                      ? "Installation cancelled. The previous runtime is unchanged."
                      : Option.isSome(error)
                        ? error.value.detail
                        : "Could not finish the OpenCode installation. Check disk space and directory access.",
                  } satisfies ProviderInstallState;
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
    .pipe(Effect.mapError(wrapFailure("start", "Could not start the OpenCode installation.")));

  const cancel = Effect.fn("OpenCodeInstallation.cancel")(function* (operationId: string) {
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

  const remove = Effect.fn("OpenCodeInstallation.remove")(
    function* (protectedBinaryPaths: ReadonlyArray<string> = []) {
      yield* gate.withPermit(
        Effect.gen(function* () {
          if (isRunning(yield* SubscriptionRef.get(state))) {
            return yield* installationError(
              "remove",
              "Cancel the active OpenCode installation before removing the managed runtime.",
            );
          }
          const realManaged = yield* fs.realPath(managedDirectory).pipe(Effect.option);
          if (Option.isSome(realManaged)) {
            const protectedCandidates = yield* resolveCanonicalPaths(protectedBinaryPaths);
            if (
              protectedCandidates.some((candidate) =>
                isInsideDirectory(candidate, realManaged.value),
              )
            ) {
              return yield* installationError(
                "remove",
                "A provider instance uses a custom path inside managed OpenCode. Clear that path before removing it.",
              );
            }
          }
          yield* fs.remove(managedDirectory, { recursive: true, force: true });
          yield* SubscriptionRef.update(
            state,
            (current) =>
              ({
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
              }) satisfies ProviderInstallState,
          );
          yield* reuseLocal();
        }).pipe(Effect.uninterruptible),
      );
    },
    Effect.mapError(
      wrapFailure(
        "remove",
        "Could not remove the managed OpenCode runtime. Check for open processes and try again.",
      ),
    ),
  );

  // Hydrate initial state on startup.
  yield* Effect.gen(function* () {
    let canRemove = false;
    if (yield* fs.exists(managedDirectory)) {
      const entries = yield* fs
        .readDirectory(managedDirectory)
        .pipe(Effect.orElseSucceed((): ReadonlyArray<string> => []));
      const now = yield* Clock.currentTimeMillis;
      for (const entry of entries) {
        if (!entry.startsWith(".install-") && !entry.startsWith(".active-")) continue;
        const target = path.join(managedDirectory, entry);
        const info = yield* fs.stat(target).pipe(Effect.option);
        if (Option.isNone(info)) continue;
        const modifiedAt = Option.match(info.value.mtime, {
          onNone: () => now,
          onSome: (date) => date.getTime(),
        });
        if (now - modifiedAt < STAGING_STALE_AFTER_MS) continue;
        yield* fs.remove(target, { recursive: true, force: true }).pipe(Effect.ignore);
      }
      const remaining = yield* fs.readDirectory(managedDirectory).pipe(Effect.option);
      canRemove = Option.isNone(remaining) || remaining.value.length > 0;
    }
    yield* SubscriptionRef.update(state, (current) => ({ ...current, canRemove }));
    if (yield* fs.exists(activePath)) {
      const managed = yield* resolveManaged();
      yield* SubscriptionRef.update(
        state,
        (current) =>
          ({
            ...current,
            phase: "succeeded",
            version: managed.version,
            installedVersion: managed.version,
            executablePath: managed.executablePath,
            source: "managed",
          }) satisfies ProviderInstallState,
      );
      return;
    }
    yield* reuseLocal();
  }).pipe(
    Effect.catch(() =>
      SubscriptionRef.update(
        state,
        (current) =>
          ({
            ...current,
            phase: "failed",
            message: "The managed OpenCode runtime is incomplete. Remove it and reinstall.",
          }) satisfies ProviderInstallState,
      ),
    ),
  );

  if (!isRunning(yield* SubscriptionRef.get(state))) yield* pruneInactiveReleases;

  return OpenCodeInstallation.of({
    managedDirectory,
    canInstall,
    resolveBinaryPath,
    probeLocalGeneration,
    start,
    cancel,
    state: SubscriptionRef.get(state),
    changes: SubscriptionRef.changes(state),
    checkForUpdate,
    remove,
  });
});
