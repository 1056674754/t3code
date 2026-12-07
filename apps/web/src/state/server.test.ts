import {
  BearerConnectionTarget,
  PrimaryConnectionTarget,
  RelayConnectionTarget,
  type EnvironmentConnectionPhase,
} from "@t3tools/client-runtime/connection";
import type { EnvironmentCatalogState } from "@t3tools/client-runtime/state/connections";
import { EnvironmentId, type KeybindingRule, type ServerConfig } from "@t3tools/contracts";
import {
  DEFAULT_KEYBINDINGS,
  DEFAULT_RESOLVED_KEYBINDINGS,
  compileResolvedKeybindingsConfig,
  extractKeybindingOverrides,
} from "@t3tools/shared/keybindings";
import * as Option from "effect/Option";
import { AsyncResult, Atom, AtomRegistry } from "effect/reactivity";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";

import { environmentCatalog } from "../connection/catalog";
import {
  shouldSubscribeEnvironmentThemes,
  WEB_SERVER_CONFIG_SUBSCRIPTION_OPTIONS,
} from "../connection/runtime";
import { resolveShortcutCommand } from "../keybindings";
import { primaryEnvironmentIdAtom } from "./primaryEnvironment";
import {
  createProviderLastCheckedAtAtom,
  createRelayTracingAllowedAtom,
  createShortcutKeybindingsAtom,
  latestProviderCheckedAt,
  providerManualRefreshStampAtom,
  relayTracingAllowedAtom,
  serverEnvironment,
} from "./server";
import { environmentSession } from "./session";

const PRIMARY = EnvironmentId.make("primary");
const A = EnvironmentId.make("a");
const B = EnvironmentId.make("b");

// The reporter's swap: Cmd+N opens a local thread instead of a regular one.
const SWAPPED: KeybindingRule[] = [{ key: "mod+n", command: "chat.newLocal" }];
const STALE: KeybindingRule[] = [{ key: "mod+n", command: "chat.newWithoutProject" }];

function config(
  rules: readonly KeybindingRule[],
  relayTracingAllowed?: boolean,
  telemetryEnabled?: boolean,
  extra?: {
    readonly telemetrySetting?: boolean;
    readonly telemetryDisabledByEnv?: string;
    readonly managedPolicyTelemetryOff?: boolean;
  },
) {
  return {
    environment: {
      serverVersion: "1.0.0",
      ...(extra?.telemetrySetting === undefined
        ? {}
        : { capabilities: { telemetrySetting: extra.telemetrySetting } }),
    },
    keybindings: compileResolvedKeybindingsConfig(rules),
    providers: [],
    observability: {
      relayTracingAllowed,
      ...(extra?.telemetryDisabledByEnv === undefined
        ? {}
        : { telemetryDisabledByEnv: extra.telemetryDisabledByEnv }),
    },
    ...(extra?.managedPolicyTelemetryOff === true
      ? {
          managedPolicy: {
            organization: "Example Corp",
            lockedSettings: [],
            limits: { telemetry: false },
          },
        }
      : {}),
    ...(telemetryEnabled === undefined ? {} : { settings: { telemetryEnabled } }),
  } as unknown as ServerConfig;
}

function environment(phase: EnvironmentConnectionPhase, serverConfig: ServerConfig | null) {
  return { connection: { phase, error: null, traceId: null }, serverConfig };
}

type Environment = ReturnType<typeof environment>;

function makeHarness(input: {
  primaryEnvironmentId?: EnvironmentId | null;
  primaryConfig?: ServerConfig | null;
  environments?: ReadonlyArray<readonly [EnvironmentId, Environment]>;
}) {
  const primaryEnvironmentIdAtom = Atom.make(input.primaryEnvironmentId ?? null);
  const primaryConfigAtom = Atom.make(input.primaryConfig ?? null);
  const environmentsAtom = Atom.make<ReadonlyMap<EnvironmentId, Environment>>(
    new Map(input.environments ?? []),
  );
  const keybindingsAtom = createShortcutKeybindingsAtom({
    primaryEnvironmentIdAtom,
    primaryConfigAtom,
    environmentsAtom,
  });
  const registry = AtomRegistry.make();
  registries.push(registry);
  // Keep the atom mounted, like the shortcut handlers do.
  registry.subscribe(keybindingsAtom, () => {});
  return {
    registry,
    primaryEnvironmentIdAtom,
    primaryConfigAtom,
    environmentsAtom,
    keybindings: () => registry.get(keybindingsAtom),
    cmdN: () =>
      resolveShortcutCommand(
        { key: "n", metaKey: true, ctrlKey: false, shiftKey: false, altKey: false },
        registry.get(keybindingsAtom),
        { platform: "MacIntel" },
      ),
  };
}

const registries: AtomRegistry.AtomRegistry[] = [];
afterEach(() => {
  for (const registry of registries.splice(0)) registry.dispose();
});

describe("createShortcutKeybindingsAtom", () => {
  it("updates shortcuts from the first connected, configured environment without a primary", () => {
    const harness = makeHarness({});
    const aConfig = config(STALE);
    const bConfig = config(SWAPPED);
    const edited = config([{ key: "mod+n", command: "sidebar.toggle" }]);
    expect(harness.cmdN()).toBe("chat.new");

    // One mounted consumer follows config loading, edits, disconnects and reconnects.
    for (const [a, b, command] of [
      [environment("offline", aConfig), environment("connected", bConfig), "chat.newLocal"],
      [environment("connected", null), environment("connected", bConfig), "chat.newLocal"],
      [
        environment("connected", aConfig),
        environment("connected", bConfig),
        "chat.newWithoutProject",
      ],
      [environment("connected", edited), environment("connected", bConfig), "sidebar.toggle"],
      [environment("offline", edited), environment("connected", bConfig), "chat.newLocal"],
      [environment("offline", edited), environment("offline", bConfig), "chat.new"],
      [environment("reconnecting", edited), environment("offline", bConfig), "chat.new"],
      [
        environment("connected", aConfig),
        environment("offline", bConfig),
        "chat.newWithoutProject",
      ],
    ] as const) {
      harness.registry.set(
        harness.environmentsAtom,
        new Map([
          [A, a],
          [B, b],
        ]),
      );
      expect(harness.cmdN()).toBe(command);
    }
  });

  it("uses the primary config or defaults until the primary is removed", () => {
    const harness = makeHarness({
      environments: [[B, environment("connected", config(SWAPPED))]],
    });
    expect(harness.cmdN()).toBe("chat.newLocal");

    harness.registry.set(harness.primaryEnvironmentIdAtom, PRIMARY);
    expect(harness.cmdN()).toBe("chat.new");

    harness.registry.set(harness.primaryConfigAtom, config(STALE));
    expect(harness.cmdN()).toBe("chat.newWithoutProject");

    harness.registry.set(harness.primaryConfigAtom, null);
    expect(harness.cmdN()).toBe("chat.new");

    harness.registry.set(harness.primaryEnvironmentIdAtom, null);
    expect(harness.cmdN()).toBe("chat.newLocal");
  });

  it("produces identical shortcuts for overrides-only defaults, custom bindings, and unbinds", () => {
    const emptyOverrides = makeHarness({
      primaryEnvironmentId: PRIMARY,
      primaryConfig: config([]),
    });
    expect(emptyOverrides.keybindings()).toEqual(DEFAULT_RESOLVED_KEYBINDINGS);
    expect(emptyOverrides.cmdN()).toBe("chat.new");

    const unbindCmdN: KeybindingRule[] = [
      { key: "mod+n", command: "chat.new", when: "false" },
      { key: "mod+shift+o", command: "chat.new" },
    ];
    const resolvedFull = compileResolvedKeybindingsConfig([
      ...DEFAULT_KEYBINDINGS.filter((rule) => rule.command !== "chat.new"),
      ...unbindCmdN,
    ]);
    const overrides = extractKeybindingOverrides(resolvedFull);
    expect(overrides).toHaveLength(2);
    const withUnbind = makeHarness({
      primaryEnvironmentId: PRIMARY,
      primaryConfig: {
        ...config([]),
        keybindings: overrides,
      },
    });
    expect(withUnbind.cmdN()).toBeNull();
    expect(
      resolveShortcutCommand(
        { key: "o", metaKey: true, ctrlKey: false, shiftKey: true, altKey: false },
        withUnbind.keybindings(),
        { platform: "MacIntel" },
      ),
    ).toBe("chat.new");

    // Re-declaring default `thread.steerQueuedMessage` rules after `composer.sendAlternate` preserves
    // both `Mod+Shift+Enter` and `Ctrl+Enter` steer precedence under `composerRequiresModifier`.
    const reorderedSteerFull = compileResolvedKeybindingsConfig([
      ...DEFAULT_KEYBINDINGS.filter((rule) => rule.command !== "thread.steerQueuedMessage"),
      ...DEFAULT_KEYBINDINGS.filter((rule) => rule.command === "thread.steerQueuedMessage"),
    ]);
    const extractedSteer = extractKeybindingOverrides(reorderedSteerFull);
    expect(extractedSteer).toBe(reorderedSteerFull);
    const withReorderedSteer = makeHarness({
      primaryEnvironmentId: PRIMARY,
      primaryConfig: {
        ...config([]),
        keybindings: extractedSteer,
      },
    });
    for (const composerRequiresModifier of [false, true]) {
      for (const platform of ["MacIntel", "Win32"] as const) {
        const modifier = {
          metaKey: platform === "MacIntel",
          ctrlKey: platform !== "MacIntel",
        };
        expect(
          resolveShortcutCommand(
            { key: "Enter", ...modifier, shiftKey: true, altKey: false },
            withReorderedSteer.keybindings(),
            {
              platform,
              context: { composerFocus: true, turnRunning: true, composerRequiresModifier },
            },
          ),
        ).toBe("thread.steerQueuedMessage");
        expect(
          resolveShortcutCommand(
            { key: "Enter", ...modifier, shiftKey: true, altKey: false },
            withReorderedSteer.keybindings(),
            {
              platform,
              context: { composerFocus: true, turnRunning: false, composerRequiresModifier },
            },
          ),
        ).toBe("thread.steerQueuedMessage");
        expect(
          resolveShortcutCommand(
            { key: "Enter", metaKey: false, ctrlKey: true, shiftKey: false, altKey: false },
            withReorderedSteer.keybindings(),
            {
              platform,
              context: {
                composerFocus: true,
                editableFocus: true,
                composerEmpty: true,
                turnRunning: true,
                composerRequiresModifier,
              },
            },
          ),
        ).toBe("thread.steerQueuedMessage");
        expect(
          resolveShortcutCommand(
            { key: "Enter", metaKey: false, ctrlKey: true, shiftKey: false, altKey: false },
            withReorderedSteer.keybindings(),
            {
              platform,
              context: {
                composerFocus: true,
                editableFocus: true,
                composerEmpty: false,
                turnRunning: true,
                composerRequiresModifier,
              },
            },
          ),
        ).toBe(
          platform === "MacIntel"
            ? "thread.steerQueuedMessage"
            : composerRequiresModifier
              ? null
              : "composer.sendAlternate",
        );
        expect(
          resolveShortcutCommand(
            { key: "Enter", ...modifier, shiftKey: composerRequiresModifier, altKey: false },
            emptyOverrides.keybindings(),
            {
              platform,
              context: { composerFocus: true, turnRunning: false, composerRequiresModifier },
            },
          ),
        ).toBe("composer.sendAndNextThread");
      }
    }
  });
});

it("clears relay tracing permission when the primary session ends and ignores stale prior-session config on reconnect", () => {
  const session1 = {} as never;
  const session2 = {} as never;
  const allowed = config([], true, true, { telemetrySetting: true });
  const sessionConfig = Atom.make<ServerConfig | null>(allowed);
  const transportSession = Atom.make(AsyncResult.success(Option.some(session1)));
  using _session = vi
    .spyOn(environmentSession, "initialConfigValueAtom")
    .mockReturnValue(sessionConfig);
  using _transport = vi
    .spyOn(environmentSession, "transportSessionAtom")
    .mockReturnValue(transportSession);
  // The previous session's config stream can retain its last live value across disconnect.
  const lastProjection = serverEnvironment.configProjection({ environmentId: PRIMARY, input: {} });
  const registry = AtomRegistry.make({
    initialValues: [
      [primaryEnvironmentIdAtom, PRIMARY],
      [environmentCatalog.catalogAtom, AsyncResult.success({ isReady: true, entries: new Map() })],
      [
        lastProjection,
        AsyncResult.success({
          config: allowed,
          latestEvent: { type: "snapshot", config: allowed },
          source: "live",
          session: session1,
        }),
      ],
    ],
  });
  registries.push(registry);
  const answers: Array<boolean | null> = [];
  registry.subscribe(relayTracingAllowedAtom, (answer) => answers.push(answer), {
    immediate: true,
  });

  registry.set(transportSession, AsyncResult.success(Option.none()));
  registry.set(sessionConfig, null);
  registry.set(transportSession, AsyncResult.success(Option.some(session2)));
  registry.set(sessionConfig, config([], false, false, { telemetrySetting: true }));

  expect(answers).toEqual([true, null, false]);
});

it("updates relay tracing permission when live telemetryEnabled changes without reconnecting", () => {
  const initial = config([], false, false, { telemetrySetting: true });
  const reenabled = config([], false, true, { telemetrySetting: true });
  const sessionConfig = Atom.make<ServerConfig | null>(initial);
  const liveConfig = Atom.make<ServerConfig | null>(initial);
  using _session = vi
    .spyOn(environmentSession, "initialConfigValueAtom")
    .mockReturnValue(sessionConfig);
  using _liveConfig = vi.spyOn(serverEnvironment, "configValueAtom").mockReturnValue(liveConfig);
  const registry = AtomRegistry.make({
    initialValues: [
      [primaryEnvironmentIdAtom, PRIMARY],
      [environmentCatalog.catalogAtom, AsyncResult.success({ isReady: true, entries: new Map() })],
    ],
  });
  registries.push(registry);
  const answers: Array<boolean | null> = [];
  registry.subscribe(relayTracingAllowedAtom, (answer) => answers.push(answer), {
    immediate: true,
  });

  registry.set(liveConfig, reenabled);

  expect(answers).toEqual([false, true]);
});

it("respects opt-outs across secondary environments, hosted web, and env/policy locks", () => {
  const primaryIdAtom = Atom.make<EnvironmentId | null>(null);
  const catalogAtom = Atom.make<EnvironmentCatalogState>({
    isReady: true,
    entries: new Map([
      [A, { enabled: true } as never],
      [B, { enabled: true } as never],
    ]),
  });
  const initialConfigs = new Map<EnvironmentId, Atom.Writable<ServerConfig | null>>([
    [PRIMARY, Atom.make<ServerConfig | null>(null)],
    [A, Atom.make<ServerConfig | null>(null)],
    [B, Atom.make<ServerConfig | null>(null)],
  ]);
  const liveConfigs = new Map<EnvironmentId, Atom.Writable<ServerConfig | null>>([
    [PRIMARY, Atom.make<ServerConfig | null>(null)],
    [A, Atom.make<ServerConfig | null>(null)],
    [B, Atom.make<ServerConfig | null>(null)],
  ]);
  const atom = createRelayTracingAllowedAtom({
    primaryEnvironmentIdAtom: primaryIdAtom,
    catalogValueAtom: catalogAtom,
    initialConfigValueAtom: (id) => initialConfigs.get(id)!,
    liveConfigValueAtom: (id) => liveConfigs.get(id)!,
  });
  const registry = AtomRegistry.make();
  registries.push(registry);

  // Hosted web (no primary) with no resolved environments stays unknown (null).
  expect(registry.get(atom)).toBeNull();

  // Connected secondary allowing telemetry enables it on hosted web.
  const allowed = config([], true, true, { telemetrySetting: true });
  registry.set(initialConfigs.get(A)!, allowed);
  registry.set(liveConfigs.get(A)!, allowed);
  expect(registry.get(atom)).toBe(true);

  // A second connected environment opting out turns tracing off even when primary allows it.
  registry.set(primaryIdAtom, PRIMARY);
  registry.set(initialConfigs.get(PRIMARY)!, allowed);
  registry.set(liveConfigs.get(PRIMARY)!, allowed);
  const optedOut = config([], false, false, { telemetrySetting: true });
  registry.set(initialConfigs.get(B)!, optedOut);
  registry.set(liveConfigs.get(B)!, optedOut);
  expect(registry.get(atom)).toBe(false);

  // Env var or managed policy lock cannot be overridden by live settings.
  const envLocked = config([], false, false, {
    telemetrySetting: true,
    telemetryDisabledByEnv: "DO_NOT_TRACK",
  });
  registry.set(initialConfigs.get(B)!, envLocked);
  registry.set(liveConfigs.get(B)!, config([], false, true, { telemetrySetting: true }));
  expect(registry.get(atom)).toBe(false);

  const policyLocked = config([], false, false, {
    telemetrySetting: true,
    managedPolicyTelemetryOff: true,
  });
  registry.set(initialConfigs.get(B)!, policyLocked);
  expect(registry.get(atom)).toBe(false);
});

describe("web server config subscription options", () => {
  it("enables on-demand provider catalogs, digests, and status deltas for web and desktop", () => {
    expect(WEB_SERVER_CONFIG_SUBSCRIPTION_OPTIONS).toMatchObject({
      usageLimitSources: true,
      hostPressure: true,
      usageLimitsCommand: true,
      providerCatalogsOnDemand: true,
      providerCatalogDigests: true,
      providerStatusDeltas: true,
    });
  });

  it("subscribes to environmentThemes only for the primary target unless desktop local env is disabled", () => {
    const primaryTarget = new PrimaryConnectionTarget({
      environmentId: PRIMARY,
      label: "Local",
      httpBaseUrl: "http://127.0.0.1:3773",
      wsBaseUrl: "ws://127.0.0.1:3773",
    });
    const bearerTarget = new BearerConnectionTarget({
      environmentId: A,
      label: "Remote LAN",
      connectionId: "bearer:remote",
    });
    const relayTarget = new RelayConnectionTarget({
      environmentId: B,
      label: "Remote Relay",
    });

    expect(shouldSubscribeEnvironmentThemes(primaryTarget)).toBe(true);
    expect(shouldSubscribeEnvironmentThemes(bearerTarget)).toBe(false);
    expect(shouldSubscribeEnvironmentThemes(relayTarget)).toBe(false);

    vi.stubGlobal("window", {
      desktopBridge: { getLocalEnvironmentEnabled: () => false },
    });
    try {
      expect(shouldSubscribeEnvironmentThemes(primaryTarget)).toBe(true);
      expect(shouldSubscribeEnvironmentThemes(bearerTarget)).toBe(true);
      expect(shouldSubscribeEnvironmentThemes(relayTarget)).toBe(true);
    } finally {
      vi.unstubAllGlobals();
    }
  });
});

describe("provider last checked timestamp", () => {
  it("reflects manual refresh when server checkedAt stays unchanged and yields to newer server updates", () => {
    const registry = AtomRegistry.make();
    const providersAtom = Atom.make<ReadonlyArray<{ readonly checkedAt: string }> | null>([
      { checkedAt: "2026-10-25T00:00:00.000Z" },
      { checkedAt: "2026-10-25T01:00:00.000Z" },
    ]);
    const manualStampAtom = providerManualRefreshStampAtom(A);
    const lastCheckedAtAtom = createProviderLastCheckedAtAtom(providersAtom, manualStampAtom);

    expect(registry.get(lastCheckedAtAtom)).toBe("2026-10-25T01:00:00.000Z");

    const beforeRefresh = latestProviderCheckedAt(registry.get(providersAtom) ?? []);
    registry.set(manualStampAtom, {
      refreshedAt: "2026-10-25T04:00:00.000Z",
      serverCheckedAt: beforeRefresh,
    });
    expect(registry.get(lastCheckedAtAtom)).toBe("2026-10-25T04:00:00.000Z");

    // Survives Settings unmount/remount while serverCheckedAt is unchanged.
    const unmount = registry.subscribe(lastCheckedAtAtom, () => {});
    unmount();
    expect(registry.get(lastCheckedAtAtom)).toBe("2026-10-25T04:00:00.000Z");

    // A later manual refresh while serverCheckedAt is still unchanged advances the label again.
    registry.set(manualStampAtom, {
      refreshedAt: "2026-10-25T04:20:00.000Z",
      serverCheckedAt: beforeRefresh,
    });
    expect(registry.get(lastCheckedAtAtom)).toBe("2026-10-25T04:20:00.000Z");

    // Once a real provider change pushes a new server checkedAt, prefer the authoritative server stamp.
    registry.set(providersAtom, [
      { checkedAt: "2026-10-25T00:00:00.000Z" },
      { checkedAt: "2026-10-25T04:25:00.000Z" },
    ]);
    expect(registry.get(lastCheckedAtAtom)).toBe("2026-10-25T04:25:00.000Z");

    // A manual stamp recorded on completion after a concurrent push uses the latest serverCheckedAt
    // without stepping backwards if the server clock is ahead of the client clock.
    const latestOnSuccess = latestProviderCheckedAt(registry.get(providersAtom) ?? []);
    registry.set(manualStampAtom, {
      refreshedAt: "2026-10-25T04:24:00.000Z",
      serverCheckedAt: latestOnSuccess,
    });
    expect(registry.get(lastCheckedAtAtom)).toBe("2026-10-25T04:25:00.000Z");

    registry.set(manualStampAtom, {
      refreshedAt: "2026-10-25T04:30:00.000Z",
      serverCheckedAt: latestOnSuccess,
    });
    expect(registry.get(lastCheckedAtAtom)).toBe("2026-10-25T04:30:00.000Z");

    registry.set(providersAtom, []);
    expect(registry.get(lastCheckedAtAtom)).toBeNull();
  });
});
