import { Integration, type Form, type OpenCodeClient } from "@opencode/client/effect";
import {
  ProviderSetupError,
  type ProviderAuthInteraction,
  type ProviderAuthMethod,
  type ProviderAuthRespondInput,
  type ProviderAuthState,
  type ProviderInstanceId,
} from "@t3tools/contracts";
import type { ProviderAuthController } from "@t3tools/provider-core/server/auth";
import * as Cause from "effect/Cause";
import * as Clock from "effect/Clock";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";
import * as SecureRandom from "effect/crypto/SecureRandom";

import type * as OpenCode2Server from "./OpenCode2Server.ts";

const MAX_AUTH_METHODS = 32;
const POLL_INTERVAL = "1500 millis";
const DISCOVERY_TIMEOUT = "15 seconds";
const AUTH_DEFAULT_EXPIRES_MS = 10 * 60_000;

const isSetupError = Schema.is(ProviderSetupError);

const INTEGRATION_PRIORITY: ReadonlyArray<string> = [
  "opencode",
  "opencode-console",
  "opencode-go",
  "github-copilot",
  "copilot",
  "xai",
  "grok",
  "google",
  "google-vertex",
  "anthropic",
  "openai",
  "openrouter",
  "vercel",
  "ollama",
  "lmstudio",
];

function integrationRank(id: string): number {
  const normalized = id.toLowerCase();
  const exact = INTEGRATION_PRIORITY.indexOf(normalized);
  if (exact !== -1) return exact;
  if (normalized.startsWith("opencode")) return 0;
  return INTEGRATION_PRIORITY.length;
}

function isOpenCodeConsoleIntegration(id: string): boolean {
  const normalized = id.toLowerCase();
  return (
    normalized === "opencode" || normalized === "opencode-console" || normalized === "opencode-go"
  );
}

function validHttpUrl(value: string | null | undefined): string | null {
  if (!value) return null;
  const trimmed = value.trim();
  if (!/^https?:\/\//i.test(trimmed) || trimmed.length > 16_384) return null;
  return trimmed;
}

function extractDeviceUserCode(
  url: string | null | undefined,
  instructions: string | null | undefined,
): string | null {
  if (url) {
    const parsed = URL.parse(url.trim());
    const fromQuery =
      parsed?.searchParams.get("user_code") ?? parsed?.searchParams.get("code") ?? null;
    if (fromQuery && /^[A-Za-z0-9_-]{4,64}$/.test(fromQuery.trim())) {
      return fromQuery.trim();
    }
  }
  if (!instructions) return null;
  const labeled =
    /(?:enter(?:\s+the)?\s+code|verification\s+code|one-time\s+code|code)\s*[:#-]?\s*[`"']?([A-Z0-9]{3,}(?:-[A-Z0-9]{3,})+|[A-Z0-9]{6,16})[`"']?/i.exec(
      instructions,
    );
  if (labeled?.[1]) return labeled[1].trim();
  const dashed = /\b([A-Z0-9]{4}-[A-Z0-9]{4})\b/.exec(instructions);
  if (dashed?.[1]) return dashed[1].trim();
  return null;
}

interface ResolvedIntegrationMethod {
  readonly methodId: string;
  readonly integration: Integration.Info;
  readonly method: Exclude<Integration.Method, { readonly type: "env" }>;
  readonly descriptor: ProviderAuthMethod;
}

function encodeMethodId(
  integrationId: string,
  method: Exclude<Integration.Method, { readonly type: "env" }>,
): string | null {
  const raw =
    method.type === "key" ? `key:${integrationId}` : `${method.type}:${integrationId}:${method.id}`;
  return raw.length > 0 && raw.length <= 128 ? raw : null;
}

function formatMethodLabel(
  integration: Integration.Info,
  method: Exclude<Integration.Method, { readonly type: "env" }>,
): { readonly name: string; readonly description: string | null } {
  const baseName = integration.name.trim() || integration.id;
  if (isOpenCodeConsoleIntegration(integration.id)) {
    if (method.type === "oauth") {
      return {
        name: "OpenCode Zen & Go",
        description: "Sign in with OpenCode Console (Zen & Go)",
      };
    }
    if (method.type === "key") {
      return {
        name: `${baseName} API key`,
        description: method.label?.trim() || "Connect with an OpenCode API key",
      };
    }
  }
  const detail = method.label?.trim() || null;
  if (method.type === "key") {
    return {
      name: `${baseName} API key`,
      description:
        detail && detail.toLowerCase() !== "api key" ? detail : `Use a ${baseName} API key`,
    };
  }
  if (detail && detail.toLowerCase() !== baseName.toLowerCase()) {
    return {
      name: `${baseName} (${detail})`,
      description: `Connect ${baseName} via ${detail}`,
    };
  }
  return {
    name: baseName,
    description: detail,
  };
}

function collectIntegrationMethods(
  integrations: ReadonlyArray<Integration.Info>,
): ReadonlyArray<ResolvedIntegrationMethod> {
  const sorted = integrations.toSorted((left, right) => {
    const rankDiff = integrationRank(left.id) - integrationRank(right.id);
    if (rankDiff !== 0) return rankDiff;
    return left.name.localeCompare(right.name);
  });

  const resolved: Array<ResolvedIntegrationMethod> = [];
  const seenIds = new Set<string>();

  for (const integration of sorted) {
    // Prefer OAuth methods before API key / external / command within each integration.
    const methods = integration.methods
      .filter(
        (method): method is Exclude<Integration.Method, { readonly type: "env" }> =>
          method.type !== "env",
      )
      .toSorted((left, right) => {
        const order = { oauth: 0, key: 1, external: 2, command: 3 } as const;
        return order[left.type] - order[right.type];
      });

    for (const method of methods) {
      if (resolved.length >= MAX_AUTH_METHODS) return resolved;
      const id = encodeMethodId(integration.id, method);
      if (id === null || seenIds.has(id)) continue;
      seenIds.add(id);
      const { name, description } = formatMethodLabel(integration, method);
      const connected = integration.connections.some(
        (connection) => connection.type === "credential",
      );
      resolved.push({
        methodId: id,
        integration,
        method,
        descriptor: {
          id,
          name,
          description: connected ? `${description ?? name} (connected)` : description,
          type: method.type === "key" ? "credentials" : "agent",
        },
      });
    }
  }

  return resolved;
}

function credentialFieldsFromForm(
  fields: Form.Fields | undefined,
  includeApiKey?: { readonly label: string },
): ReadonlyArray<{ readonly name: string; readonly label: string; readonly secret: boolean }> {
  const result: Array<{ readonly name: string; readonly label: string; readonly secret: boolean }> =
    [];
  if (includeApiKey) {
    result.push({ name: "key", label: includeApiKey.label, secret: true });
  }
  for (const field of fields ?? []) {
    if (result.length >= 16) break;
    if ("hidden" in field && field.hidden === true) continue;
    if (field.type !== "string" && field.type !== "number" && field.type !== "integer") continue;
    if (field.key === "key" && includeApiKey) continue;
    const label = (field.title ?? field.description ?? field.key).trim() || field.key;
    const secret =
      /key|token|secret|password/i.test(field.key) || /key|token|secret|password/i.test(label);
    result.push({ name: field.key, label, secret });
  }
  return result;
}

function buildFormAnswer(
  fields: Form.Fields | undefined,
  values: Readonly<Record<string, string>>,
): Form.Answer | undefined {
  if (!fields || fields.length === 0) return undefined;
  const answer: Record<string, string | number | boolean | ReadonlyArray<string>> = {};
  for (const field of fields) {
    const raw = values[field.key];
    if (raw === undefined) continue;
    const trimmed = raw.trim();
    if (trimmed.length === 0) continue;
    if (field.type === "number" || field.type === "integer") {
      const parsed = Number(trimmed);
      if (Number.isFinite(parsed)) answer[field.key] = parsed;
    } else if (field.type === "boolean") {
      answer[field.key] = trimmed.toLowerCase() === "true";
    } else if (field.type === "string") {
      answer[field.key] = trimmed;
    }
  }
  return Object.keys(answer).length > 0 ? answer : undefined;
}

interface AuthSnapshot {
  readonly ownerSessionId: string | null;
  readonly state: ProviderAuthState;
}

function visibleSnapshot(snapshot: AuthSnapshot, ownerSessionId: string): ProviderAuthState {
  if (snapshot.ownerSessionId === null || snapshot.ownerSessionId === ownerSessionId) {
    return snapshot.state;
  }
  const busy =
    snapshot.state.phase === "starting" ||
    snapshot.state.phase === "waiting" ||
    snapshot.state.phase === "verifying";
  return {
    ...snapshot.state,
    flowId: null,
    authorizationUrl: null,
    interaction: null,
    expiresAt: null,
    ...(busy ? { message: "Sign-in is in progress in another client." } : {}),
  };
}

interface ActiveFlow {
  readonly id: string;
  readonly ownerSessionId: string;
  readonly method: ResolvedIntegrationMethod;
  readonly pendingResponse: Deferred.Deferred<ProviderAuthRespondInput["response"]>;
  codeDeferred: Deferred.Deferred<string> | null;
  activeInteractionId: string | null;
  fiber: Fiber.Fiber<void> | undefined;
  cancelRemote: Effect.Effect<void> | undefined;
}

interface OpenCode2AuthSummary {
  readonly connectedCount: number;
  readonly labels: ReadonlyArray<string>;
  readonly canLogout: boolean;
}

interface OpenCode2Auth {
  readonly controller: ProviderAuthController;
  readonly readAuthSummary: Effect.Effect<OpenCode2AuthSummary>;
}

export const makeOpenCode2Auth = Effect.fn("makeOpenCode2Auth")(function* (options: {
  readonly instanceId: ProviderInstanceId;
  readonly credentialBinding: NonNullable<ProviderAuthController["credentialBinding"]>;
  readonly server: OpenCode2Server.OpenCode2Server["Service"];
  readonly directoryForConnection: (
    connection: OpenCode2Server.OpenCode2Connection,
  ) => string | undefined;
  readonly onAuthChanged: Effect.Effect<void>;
}) {
  const random = yield* SecureRandom.SecureRandom;
  const scope = yield* Scope.Scope;
  const gate = yield* Semaphore.make(1);

  let discoveredMethods: ReadonlyArray<ResolvedIntegrationMethod> = [];
  let hasDiscovered = false;
  let activeFlow: ActiveFlow | undefined;
  let loggingOut = false;
  const sessions = new Set<Scope.Closeable>();
  const stopOwnedSessions = Effect.suspend(() =>
    Effect.forEach(Array.from(sessions), (session) => Scope.close(session, Exit.void), {
      discard: true,
      concurrency: "unbounded",
    }),
  );

  const baseState = (patch: Partial<ProviderAuthState> = {}): ProviderAuthState => ({
    instanceId: options.instanceId,
    phase: "idle",
    flowId: null,
    authorizationUrl: null,
    expiresAt: null,
    message: null,
    interaction: null,
    credentialOwner: options.credentialBinding.owner,
    ...(hasDiscovered ? { methods: discoveredMethods.map((entry) => entry.descriptor) } : {}),
    ...patch,
  });

  const snapshot = yield* SubscriptionRef.make<AuthSnapshot>({
    ownerSessionId: null,
    state: baseState(),
  });

  const setupError = (operation: string, detail: string, cause?: unknown) =>
    new ProviderSetupError({
      instanceId: options.instanceId,
      operation,
      detail,
      ...(cause === undefined ? {} : { cause }),
    });

  const locationOf = (connection: OpenCode2Server.OpenCode2Connection) => {
    const directory = options.directoryForConnection(connection);
    return directory === undefined ? undefined : { directory };
  };

  const publish = (ownerSessionId: string | null, next: ProviderAuthState) =>
    SubscriptionRef.set(snapshot, {
      ownerSessionId,
      state: {
        ...next,
        ...(hasDiscovered ? { methods: discoveredMethods.map((entry) => entry.descriptor) } : {}),
      },
    });

  const discoverMethodsFromClient = Effect.fn("OpenCode2Auth.discoverMethodsFromClient")(function* (
    client: OpenCodeClient,
    location: { readonly directory: string } | undefined,
  ) {
    const listed = yield* client.integration.list(location ? { location } : undefined);
    discoveredMethods = collectIntegrationMethods(listed.data);
    hasDiscovered = true;
    yield* SubscriptionRef.update(snapshot, (current) => ({
      ...current,
      state: {
        ...current.state,
        methods: discoveredMethods.map((entry) => entry.descriptor),
      },
    }));
    return discoveredMethods;
  });

  const refreshMethods = options.server
    .withConnection((connection) =>
      discoverMethodsFromClient(connection.client, locationOf(connection)),
    )
    .pipe(Effect.timeout(DISCOVERY_TIMEOUT), Effect.asVoid, Effect.ignore);

  const readAuthSummary: Effect.Effect<OpenCode2AuthSummary> = options.server
    .withConnection((connection) =>
      Effect.all(
        {
          credentials: connection.client.credential.list().pipe(Effect.orElseSucceed(() => [])),
          integrations: connection.client.integration
            .list(locationOf(connection) ? { location: locationOf(connection) } : undefined)
            .pipe(
              Effect.map((response) => response.data),
              Effect.orElseSucceed(() => [] as ReadonlyArray<Integration.Info>),
            ),
        },
        { concurrency: "unbounded" },
      ).pipe(
        Effect.map(({ credentials, integrations }) => {
          const namesById = new Map(integrations.map((entry) => [entry.id, entry.name]));
          const labels = new Set<string>();
          for (const entry of credentials) {
            if (!entry.active) continue;
            const name = namesById.get(entry.integrationID) ?? entry.integrationID;
            labels.add(name);
          }
          for (const integration of integrations) {
            if (
              integration.connections.some(
                (connection) => connection.type === "credential" && !connection.status,
              )
            ) {
              labels.add(integration.name);
            }
          }
          return {
            connectedCount: labels.size,
            labels: [...labels],
            canLogout: credentials.length > 0,
          } satisfies OpenCode2AuthSummary;
        }),
      ),
    )
    .pipe(
      Effect.timeout("5 seconds"),
      Effect.orElseSucceed((): OpenCode2AuthSummary => ({
        connectedCount: 0,
        labels: [],
        canLogout: false,
      })),
    );

  const cancelRemoteAttempt = (flow: ActiveFlow) =>
    Effect.suspend(() => {
      const cancel = flow.cancelRemote;
      flow.cancelRemote = undefined;
      return cancel ? cancel.pipe(Effect.timeout("5 seconds"), Effect.ignore) : Effect.void;
    });

  const awaitPendingResponse = Effect.fn("OpenCode2Auth.awaitPendingResponse")(function* (
    flow: ActiveFlow,
    expiresAtMs: number,
    integrationName: string,
  ) {
    const remainingMs = Math.max(0, expiresAtMs - (yield* Clock.currentTimeMillis));
    const responseOption = yield* Deferred.await(flow.pendingResponse).pipe(
      Effect.timeoutOption(Duration.millis(remainingMs)),
    );
    flow.activeInteractionId = null;
    if (Option.isNone(responseOption)) {
      return yield* setupError("start", `${integrationName} sign-in expired. Try again.`);
    }
    return responseOption.value;
  });

  const runFlow = Effect.fn("OpenCode2Auth.runFlow")(function* (flow: ActiveFlow) {
    const { integration, method } = flow.method;
    const integrationID = integration.id;
    const integrationName = integration.name.trim() || integration.id;

    const finishSuccess = Effect.fn("OpenCode2Auth.finishSuccess")(function* (
      client: OpenCodeClient,
      location: { readonly directory: string } | undefined,
    ) {
      yield* discoverMethodsFromClient(client, location).pipe(Effect.ignore);
      yield* publish(
        flow.ownerSessionId,
        baseState({
          phase: "succeeded",
          flowId: flow.id,
          message: `Connected to ${integrationName}.`,
        }),
      );
      yield* options.onAuthChanged.pipe(Effect.ignore);
    });

    yield* options.server.withConnection((connection) =>
      Effect.gen(function* () {
        const { client } = connection;
        const location = locationOf(connection);

        if (method.type === "key") {
          const fields = credentialFieldsFromForm(method.form, {
            label: method.label?.trim() || `${integrationName} API key`,
          });
          const interactionId = `key-${flow.id}`;
          const expiresAtMs = (yield* Clock.currentTimeMillis) + AUTH_DEFAULT_EXPIRES_MS;
          flow.activeInteractionId = interactionId;
          yield* publish(
            flow.ownerSessionId,
            baseState({
              phase: "waiting",
              flowId: flow.id,
              expiresAt: DateTime.formatIso(DateTime.makeUnsafe(expiresAtMs)),
              message: `Enter your ${integrationName} credentials.`,
              interaction: {
                type: "credentials",
                id: interactionId,
                fields,
              },
            }),
          );
          const response = yield* awaitPendingResponse(flow, expiresAtMs, integrationName);
          if (response.type !== "credentials") {
            return yield* setupError("respond", "Expected credentials input.");
          }
          const key = (response.values.key ?? "").trim();
          const answer = buildFormAnswer(method.form, response.values);
          if (key.length === 0 && answer === undefined) {
            return yield* setupError("respond", `Enter your ${integrationName} API key.`);
          }
          yield* publish(
            flow.ownerSessionId,
            baseState({
              phase: "verifying",
              flowId: flow.id,
              message: `Connecting to ${integrationName}…`,
            }),
          );
          yield* client.integration.connect.key({
            integrationID,
            key,
            ...(answer ? { answer } : {}),
            ...(location ? { location } : {}),
          });
          yield* finishSuccess(client, location);
          return;
        }

        if (method.type === "external") {
          let answer: Form.Answer | undefined;
          const fields = credentialFieldsFromForm(method.form);
          if (fields.length > 0) {
            const interactionId = `external-${flow.id}`;
            const expiresAtMs = (yield* Clock.currentTimeMillis) + AUTH_DEFAULT_EXPIRES_MS;
            flow.activeInteractionId = interactionId;
            yield* publish(
              flow.ownerSessionId,
              baseState({
                phase: "waiting",
                flowId: flow.id,
                expiresAt: DateTime.formatIso(DateTime.makeUnsafe(expiresAtMs)),
                message: `Configure ${integrationName} connection.`,
                interaction: {
                  type: "credentials",
                  id: interactionId,
                  fields,
                },
              }),
            );
            const response = yield* awaitPendingResponse(flow, expiresAtMs, integrationName);
            if (response.type !== "credentials") {
              return yield* setupError("respond", "Expected form values.");
            }
            answer = buildFormAnswer(method.form, response.values);
          }
          yield* publish(
            flow.ownerSessionId,
            baseState({
              phase: "verifying",
              flowId: flow.id,
              message: `Connecting to ${integrationName}…`,
            }),
          );
          yield* client.integration.connect.external({
            integrationID,
            methodID: method.id,
            ...(answer ? { answer } : {}),
            ...(location ? { location } : {}),
          });
          yield* finishSuccess(client, location);
          return;
        }

        if (method.type === "command") {
          const started = yield* client.integration.command.connect({
            integrationID,
            methodID: method.id,
            ...(location ? { location } : {}),
          });
          const attemptID = started.data.attemptID;
          flow.cancelRemote = client.integration.command
            .cancel({
              integrationID,
              attemptID,
              ...(location ? { location } : {}),
            })
            .pipe(Effect.ignore);
          const nowMs = yield* Clock.currentTimeMillis;
          const expiresAtMs =
            started.data.time.expires > nowMs
              ? started.data.time.expires
              : nowMs + AUTH_DEFAULT_EXPIRES_MS;
          const expiresAt = DateTime.formatIso(DateTime.makeUnsafe(expiresAtMs));
          yield* publish(
            flow.ownerSessionId,
            baseState({
              phase: "waiting",
              flowId: flow.id,
              expiresAt,
              message: `Completing ${integrationName} sign-in…`,
            }),
          );
          while (true) {
            const status = yield* client.integration.command.status({
              integrationID,
              attemptID,
              ...(location ? { location } : {}),
            });
            if (status.data.status === "complete") {
              flow.cancelRemote = undefined;
              yield* finishSuccess(client, location);
              return;
            }
            if (status.data.status === "failed") {
              flow.cancelRemote = undefined;
              return yield* setupError(
                "start",
                status.data.message || `${integrationName} sign-in failed.`,
              );
            }
            if (status.data.status === "expired") {
              flow.cancelRemote = undefined;
              return yield* setupError("start", `${integrationName} sign-in expired. Try again.`);
            }
            if (status.data.message?.trim()) {
              yield* publish(
                flow.ownerSessionId,
                baseState({
                  phase: "waiting",
                  flowId: flow.id,
                  expiresAt,
                  message: status.data.message.trim(),
                }),
              );
            }
            if ((yield* Clock.currentTimeMillis) >= expiresAtMs) {
              yield* cancelRemoteAttempt(flow);
              return yield* setupError("start", `${integrationName} sign-in expired. Try again.`);
            }
            yield* Effect.sleep(POLL_INTERVAL);
          }
        }

        // OAuth method (auto/device-code polling or code-paste).
        let answer: Form.Answer | undefined;
        const fields = credentialFieldsFromForm(method.form);
        if (fields.length > 0) {
          const interactionId = `oauth-form-${flow.id}`;
          const expiresAtMs = (yield* Clock.currentTimeMillis) + AUTH_DEFAULT_EXPIRES_MS;
          flow.activeInteractionId = interactionId;
          yield* publish(
            flow.ownerSessionId,
            baseState({
              phase: "waiting",
              flowId: flow.id,
              expiresAt: DateTime.formatIso(DateTime.makeUnsafe(expiresAtMs)),
              message: `Configure ${integrationName} sign-in.`,
              interaction: {
                type: "credentials",
                id: interactionId,
                fields,
              },
            }),
          );
          const response = yield* awaitPendingResponse(flow, expiresAtMs, integrationName);
          if (response.type !== "credentials") {
            return yield* setupError("respond", "Expected form values.");
          }
          answer = buildFormAnswer(method.form, response.values);
        }

        const started = yield* client.integration.oauth.connect({
          integrationID,
          methodID: method.id,
          ...(answer ? { answer } : {}),
          ...(location ? { location } : {}),
        });
        const attempt = started.data;
        const attemptID = attempt.attemptID;
        flow.cancelRemote = client.integration.oauth
          .cancel({
            integrationID,
            attemptID,
            ...(location ? { location } : {}),
          })
          .pipe(Effect.ignore);

        const nowMs = yield* Clock.currentTimeMillis;
        const expiresAtMs =
          attempt.time.expires > nowMs ? attempt.time.expires : nowMs + AUTH_DEFAULT_EXPIRES_MS;
        const expiresAt = DateTime.formatIso(DateTime.makeUnsafe(expiresAtMs));
        const authUrl = validHttpUrl(attempt.url);
        const instructions =
          attempt.instructions.trim() || `Complete ${integrationName} sign-in in your browser.`;

        if (attempt.mode === "code") {
          const codeDeferred = yield* Deferred.make<string>();
          flow.codeDeferred = codeDeferred;
          flow.activeInteractionId = attemptID;
          const interaction: ProviderAuthInteraction = {
            type: "credentials",
            id: attemptID,
            fields: [{ name: "code", label: "Authorization code", secret: false }],
          };
          yield* publish(
            flow.ownerSessionId,
            baseState({
              phase: "waiting",
              flowId: flow.id,
              authorizationUrl: authUrl,
              expiresAt,
              message: instructions,
              interaction,
            }),
          );
          const remainingMs = Math.max(0, expiresAtMs - (yield* Clock.currentTimeMillis));
          const codeOption = yield* Deferred.await(codeDeferred).pipe(
            Effect.timeoutOption(Duration.millis(remainingMs)),
          );
          flow.codeDeferred = null;
          flow.activeInteractionId = null;
          if (Option.isNone(codeOption)) {
            yield* cancelRemoteAttempt(flow);
            return yield* setupError("start", `${integrationName} sign-in expired. Try again.`);
          }
          const code = codeOption.value;
          yield* publish(
            flow.ownerSessionId,
            baseState({
              phase: "verifying",
              flowId: flow.id,
              message: `Verifying ${integrationName} sign-in…`,
            }),
          );
          yield* client.integration.oauth
            .complete({
              integrationID,
              attemptID,
              code,
              ...(location ? { location } : {}),
            })
            .pipe(Effect.onError(() => cancelRemoteAttempt(flow)));
          flow.cancelRemote = undefined;
          yield* finishSuccess(client, location);
          return;
        }

        // Auto / device code polling flow.
        const userCode = extractDeviceUserCode(authUrl, instructions);
        const interaction: ProviderAuthInteraction | null =
          authUrl && userCode
            ? {
                type: "deviceCode",
                id: attemptID,
                url: authUrl,
                userCode,
              }
            : authUrl
              ? {
                  type: "browser",
                  id: attemptID,
                  url: authUrl,
                  requiresConsent: false,
                }
              : null;
        flow.activeInteractionId = attemptID;
        yield* publish(
          flow.ownerSessionId,
          baseState({
            phase: "waiting",
            flowId: flow.id,
            authorizationUrl: authUrl,
            expiresAt,
            message: instructions,
            interaction,
          }),
        );

        while (true) {
          const status = yield* client.integration.oauth.status({
            integrationID,
            attemptID,
            ...(location ? { location } : {}),
          });
          if (status.data.status === "complete") {
            flow.cancelRemote = undefined;
            yield* finishSuccess(client, location);
            return;
          }
          if (status.data.status === "failed") {
            flow.cancelRemote = undefined;
            return yield* setupError(
              "start",
              status.data.message || `${integrationName} sign-in failed.`,
            );
          }
          if (status.data.status === "expired") {
            flow.cancelRemote = undefined;
            return yield* setupError("start", `${integrationName} sign-in expired. Try again.`);
          }
          if ((yield* Clock.currentTimeMillis) >= expiresAtMs) {
            yield* cancelRemoteAttempt(flow);
            return yield* setupError("start", `${integrationName} sign-in expired. Try again.`);
          }
          yield* Effect.sleep(POLL_INTERVAL);
        }
      }),
    );
  });

  const stopFlow = Effect.fn("OpenCode2Auth.stopFlow")(function* (flow: ActiveFlow) {
    yield* cancelRemoteAttempt(flow);
    if (flow.fiber) {
      yield* Fiber.interrupt(flow.fiber).pipe(Effect.ignore);
    }
  });

  const cancelActiveFlow = Effect.fn("OpenCode2Auth.cancelActiveFlow")(function* () {
    const flow = activeFlow;
    if (!flow) return;
    activeFlow = undefined;
    yield* stopFlow(flow);
  });

  yield* Effect.addFinalizer(() => cancelActiveFlow());

  const controller: ProviderAuthController = {
    credentialBinding: options.credentialBinding,
    isChangingCredentials: Effect.sync(() => activeFlow !== undefined || loggingOut),
    invalidate: gate.withPermit(
      Effect.gen(function* () {
        if (activeFlow !== undefined || loggingOut) return;
        yield* stopOwnedSessions;
        yield* publish(
          null,
          baseState({
            phase: "idle",
            message: "This provider's shared sign-in changed.",
          }),
        );
      }),
    ),
    withAccess: (task) =>
      Effect.uninterruptibleMask((restore) =>
        Effect.gen(function* () {
          const parent = yield* Scope.Scope;
          const child = yield* gate.withPermit(
            Effect.gen(function* () {
              if (activeFlow !== undefined || loggingOut) {
                return yield* setupError(
                  "session",
                  "Provider sign-in is changing. Try again after it finishes.",
                );
              }
              const child = yield* Scope.make();
              sessions.add(child);
              yield* Scope.addFinalizer(
                child,
                Effect.sync(() => {
                  sessions.delete(child);
                }),
              );
              yield* Scope.addFinalizer(parent, Scope.close(child, Exit.void));
              return child;
            }),
          );
          const fiber = yield* restore(task).pipe(
            Effect.provideService(Scope.Scope, child),
            Effect.forkIn(child),
          );
          return yield* restore(Fiber.await(fiber)).pipe(
            Effect.flatten,
            Effect.onExit((result) =>
              Exit.isFailure(result) ? Scope.close(child, Exit.void) : Effect.void,
            ),
          );
        }),
      ),
    refreshMethods,
    start: Effect.fn("OpenCode2Auth.start")(function* (
      ownerSessionId,
      stopSessions = Effect.void,
      requestedMethodId,
    ) {
      return yield* gate.withPermit(
        Effect.gen(function* () {
          if (loggingOut) {
            return yield* setupError(
              "start",
              "Sign-out is in progress. Try again after it finishes.",
            );
          }

          const methods =
            hasDiscovered && discoveredMethods.length > 0
              ? discoveredMethods
              : yield* options.server
                  .withConnection((connection) =>
                    discoverMethodsFromClient(connection.client, locationOf(connection)),
                  )
                  .pipe(
                    Effect.timeout(DISCOVERY_TIMEOUT),
                    Effect.mapError((cause) =>
                      setupError(
                        "start",
                        "Could not connect to OpenCode to load sign-in methods. Make sure OpenCode 2 is installed and running.",
                        cause,
                      ),
                    ),
                  );

          const selected =
            (requestedMethodId
              ? methods.find((entry) => entry.methodId === requestedMethodId)
              : methods[0]) ?? null;

          if (selected === null) {
            return yield* setupError(
              "start",
              requestedMethodId
                ? "That OpenCode sign-in method is no longer available. Refresh and try again."
                : "No OpenCode sign-in methods were reported by the server.",
            );
          }

          const flowId = yield* random.uuidV4();
          const pendingResponse = yield* Deferred.make<ProviderAuthRespondInput["response"]>();

          yield* cancelActiveFlow();

          const flow: ActiveFlow = {
            id: flowId,
            ownerSessionId,
            method: selected,
            pendingResponse,
            codeDeferred: null,
            activeInteractionId: null,
            fiber: undefined,
            cancelRemote: undefined,
          };
          activeFlow = flow;

          const startingState = baseState({
            phase: "starting",
            flowId,
            message: `Starting ${selected.descriptor.name}…`,
          });
          yield* publish(ownerSessionId, startingState);

          const work = stopSessions.pipe(
            Effect.ensuring(stopOwnedSessions),
            Effect.andThen(runFlow(flow)),
            Effect.onExit((exit) =>
              Exit.isFailure(exit)
                ? Effect.gen(function* () {
                    if (activeFlow !== flow) return;
                    activeFlow = undefined;
                    const cancelled = Cause.hasInterruptsOnly(exit.cause);
                    const error = Cause.findErrorOption(exit.cause);
                    const detail = cancelled
                      ? "Sign-in cancelled."
                      : Option.isSome(error) && isSetupError(error.value)
                        ? error.value.detail
                        : Option.isSome(error) && error.value instanceof Error
                          ? error.value.message
                          : `Could not complete ${selected.descriptor.name}. Try again.`;
                    yield* publish(
                      ownerSessionId,
                      baseState({
                        phase: cancelled ? "cancelled" : "failed",
                        flowId,
                        message: detail,
                      }),
                    );
                  })
                : Effect.sync(() => {
                    if (activeFlow === flow) activeFlow = undefined;
                  }),
            ),
            Effect.ignoreCause,
          );
          flow.fiber = yield* Effect.forkIn(Effect.interruptible(work), scope);
          return startingState;
        }),
      );
    }),

    respond: Effect.fn("OpenCode2Auth.respond")(function* (ownerSessionId, input) {
      const flow = activeFlow;
      if (!flow || flow.id !== input.flowId || flow.ownerSessionId !== ownerSessionId) {
        return yield* setupError("respond", "This sign-in flow is no longer active.");
      }
      if (flow.activeInteractionId !== null && input.interactionId !== flow.activeInteractionId) {
        return yield* setupError("respond", "This sign-in step is no longer active.");
      }
      if (flow.codeDeferred !== null && input.response.type === "credentials") {
        const code = (input.response.values.code ?? "").trim();
        if (!code) {
          return yield* setupError("respond", "Enter the authorization code to continue.");
        }
        yield* Deferred.succeed(flow.codeDeferred, code);
      } else {
        yield* Deferred.succeed(flow.pendingResponse, input.response);
      }
      return visibleSnapshot(yield* SubscriptionRef.get(snapshot), ownerSessionId);
    }),

    complete: Effect.fn("OpenCode2Auth.complete")(function* (ownerSessionId, input) {
      const flow = activeFlow;
      if (!flow || flow.id !== input.flowId || flow.ownerSessionId !== ownerSessionId) {
        return yield* setupError("complete", "This sign-in flow is no longer active.");
      }
      if (flow.codeDeferred === null) {
        return yield* setupError(
          "complete",
          "This sign-in completes automatically in your browser.",
        );
      }
      const parsed = URL.parse(input.callbackUrl.trim());
      const code = parsed?.searchParams.get("code")?.trim() || input.callbackUrl.trim();
      yield* Deferred.succeed(flow.codeDeferred, code);
      return visibleSnapshot(yield* SubscriptionRef.get(snapshot), ownerSessionId);
    }),

    cancel: Effect.fn("OpenCode2Auth.cancel")(function* (ownerSessionId, flowId) {
      return yield* gate.withPermit(
        Effect.gen(function* () {
          const flow = activeFlow;
          if (!flow || flow.id !== flowId || flow.ownerSessionId !== ownerSessionId) {
            return visibleSnapshot(yield* SubscriptionRef.get(snapshot), ownerSessionId);
          }
          yield* cancelActiveFlow();
          const cancelledState = baseState({
            phase: "cancelled",
            flowId,
            message: "Sign-in cancelled.",
          });
          yield* publish(ownerSessionId, cancelledState);
          return cancelledState;
        }),
      );
    }),

    logout: Effect.fn("OpenCode2Auth.logout")(function* (stopSessions) {
      const flow = yield* gate.withPermit(
        Effect.gen(function* () {
          if (loggingOut) {
            return yield* setupError("logout", "Sign-out is already in progress.");
          }
          loggingOut = true;
          const current = activeFlow;
          activeFlow = undefined;
          return current;
        }),
      );
      return yield* Effect.gen(function* () {
        const result = yield* Effect.gen(function* () {
          if (flow) {
            yield* stopFlow(flow);
          }
          yield* stopSessions.pipe(Effect.ensuring(stopOwnedSessions));
          return yield* options.server
            .withConnection((connection) =>
              Effect.gen(function* () {
                const credentials = yield* connection.client.credential.list();
                let removedCount = 0;
                const failures: Array<unknown> = [];
                for (const entry of credentials) {
                  const outcome = yield* Effect.exit(
                    connection.client.credential.remove({ credentialID: entry.id }),
                  );
                  if (Exit.isSuccess(outcome)) {
                    removedCount += 1;
                  } else {
                    if (Cause.hasInterrupts(outcome.cause)) {
                      return yield* Effect.failCause(outcome.cause);
                    }
                    failures.push(Cause.squash(outcome.cause));
                  }
                }
                yield* discoverMethodsFromClient(connection.client, locationOf(connection)).pipe(
                  Effect.ignore,
                );
                return { total: credentials.length, removedCount, failures };
              }),
            )
            .pipe(
              Effect.mapError((cause) =>
                setupError("logout", "Could not remove OpenCode credentials.", cause),
              ),
            );
        }).pipe(Effect.exit);

        if (Exit.isFailure(result)) {
          const error = Cause.findErrorOption(result.cause);
          const detail =
            Option.isSome(error) && isSetupError(error.value)
              ? error.value.detail
              : "Could not remove OpenCode credentials.";
          yield* publish(
            null,
            baseState({
              phase: "failed",
              message: detail,
            }),
          );
          yield* options.onAuthChanged.pipe(Effect.ignore);
          return yield* Effect.failCause(result.cause);
        }

        const { total, removedCount, failures } = result.value;
        if (failures.length > 0) {
          const detail =
            removedCount > 0
              ? `Removed ${removedCount} of ${total} OpenCode credentials, but ${failures.length} could not be removed. Try signing out again.`
              : "Could not remove OpenCode credentials. Try signing out again.";
          yield* publish(
            null,
            baseState({
              phase: "failed",
              message: detail,
            }),
          );
          yield* options.onAuthChanged.pipe(Effect.ignore);
          return yield* setupError("logout", detail, failures[0]);
        }

        const next = baseState({
          phase: "idle",
          message: null,
        });
        yield* publish(null, next);
        yield* options.onAuthChanged.pipe(Effect.ignore);
        return next;
      }).pipe(
        Effect.ensuring(
          Effect.sync(() => {
            loggingOut = false;
          }),
        ),
      );
    }, Effect.uninterruptible),

    subscribe: (ownerSessionId) =>
      Stream.unwrap(
        Effect.gen(function* () {
          if (!hasDiscovered) {
            yield* Effect.forkIn(refreshMethods, scope);
          }
          return SubscriptionRef.changes(snapshot).pipe(
            Stream.map((entry) => visibleSnapshot(entry, ownerSessionId)),
          );
        }),
      ),
  };

  return {
    controller,
    readAuthSummary,
  } satisfies OpenCode2Auth;
});
