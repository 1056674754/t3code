import {
  CommandId,
  IDLE_COMPACTION_TEXT,
  MessageId,
  resolveIdleCompaction,
  resolveProjectProviderInstanceEnabled,
  type RunId,
  type ThreadId,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as FiberMap from "effect/FiberMap";
import * as Option from "effect/Option";
import * as Stream from "effect/Stream";

import { forkParked } from "../serverActivation.ts";
import * as ServerSettings from "../serverSettings.ts";
import { idleCompactionWindow, isIdleCompactionDriver } from "./IdleCompaction.ts";
import * as Orchestrator from "./Orchestrator.ts";
import * as PendingIdleCompactions from "./PendingIdleCompactions.ts";
import * as ProjectionStore from "./ProjectionStore.ts";

/**
 * When a run completes on a compaction-capable provider set to compact before
 * the cache expires, persists the deadline in SQLite, waits until shortly
 * before its prompt cache expires, and sends `/compact` as a visible T3 Code
 * turn. Pending timers are restored on server restart.
 */
export const make = Effect.gen(function* () {
  const orchestrator = yield* Orchestrator.OrchestratorV2;
  const projections = yield* ProjectionStore.ProjectionStoreV2;
  const settings = yield* ServerSettings.ServerSettingsService;
  const pending = yield* Effect.serviceOption(PendingIdleCompactions.PendingIdleCompactions);

  const clearPending = (threadId: ThreadId) =>
    Option.isSome(pending) ? pending.value.remove(threadId) : Effect.void;
  const clearPendingForRun = (threadId: ThreadId, runId: RunId) =>
    Option.isSome(pending) ? pending.value.removeForRun(threadId, runId) : Effect.void;
  const savePending = (entry: PendingIdleCompactions.PendingIdleCompaction) =>
    Option.isSome(pending) ? pending.value.upsert(entry) : Effect.void;

  const compactWhenDue = Effect.fn("IdleCompactionService.compactWhenDue")(
    function* (threadId: ThreadId, completedRunId: RunId) {
      let runId = completedRunId;
      // Loops after the wait or a retarget: the thread may have moved on.
      while (true) {
        const current = yield* settings.getSettings;
        const thread = yield* projections.getThread(threadId);
        const driver = Object.hasOwn(current.providerInstances, thread.providerInstanceId)
          ? current.providerInstances[thread.providerInstanceId]?.driver
          : thread.providerInstanceId;
        if (
          driver === undefined ||
          !isIdleCompactionDriver(driver) ||
          resolveIdleCompaction(current, thread.providerInstanceId) !== "beforeCacheExpires" ||
          !resolveProjectProviderInstanceEnabled(
            current,
            thread.projectId,
            thread.providerInstanceId,
          )
        ) {
          yield* clearPending(threadId);
          return;
        }
        const activeProviderThreadIds =
          thread.activeProviderThreadId === null ? [] : [thread.activeProviderThreadId];
        const records = yield* projections.getThreadRecords(
          threadId,
          [
            "runs",
            "messages",
            "providerThreads",
            "providerTurns",
            "runtimeRequests",
            "turnItems",
            "contextTransfers",
          ],
          {
            messageRunIds: [runId],
            turnItemStatuses: ["pending", "running", "waiting"],
            // The latest run, active runs that hold background work, and rolled-back runs whose
            // items it ignores.
            runStatuses: ["preparing", "starting", "running", "rolled_back"],
            includeLatestRun: true,
            // Without an active provider thread there is no session to compact.
            providerThreadIds: activeProviderThreadIds,
            providerTurnThreadIds: activeProviderThreadIds,
            latestProviderTurnUsageOnly: true,
            runtimeRequestStatuses: ["pending"],
            contextTransferStatuses: ["pending"],
          },
        );
        if (
          resolveIdleCompaction(current, records.thread.providerInstanceId) !==
            "beforeCacheExpires" ||
          !resolveProjectProviderInstanceEnabled(
            current,
            records.thread.projectId,
            records.thread.providerInstanceId,
          )
        ) {
          yield* clearPending(threadId);
          return;
        }
        const latestRun = records.runs
          .filter((run) => run.status !== "cancelled" || run.startedAt !== null)
          .reduce<(typeof records.runs)[number] | undefined>(
            (latest, run) => (latest === undefined || run.ordinal > latest.ordinal ? run : latest),
            undefined,
          );
        // A late update for an earlier run replaced the latest run's timer, so take it over.
        if (latestRun?.status === "completed" && latestRun.id !== runId) {
          runId = latestRun.id;
          continue;
        }
        const nowMs = DateTime.toEpochMillis(yield* DateTime.now);
        const window = idleCompactionWindow(records, nowMs);
        if (window?.runId !== runId) {
          yield* clearPending(threadId);
          return;
        }
        if (nowMs < window.startMs) {
          yield* savePending({
            threadId,
            runId,
            compactAtMs: window.startMs,
            expiresAtMs: window.endMs,
          });
          yield* Effect.sleep(Duration.millis(window.startMs - nowMs));
          continue;
        }
        yield* orchestrator.dispatch({
          type: "message.dispatch",
          // One compaction per completed run, even across duplicate events.
          commandId: CommandId.make(`server:idle-compact:${threadId}:${runId}`),
          messageId: MessageId.make(`idle-compact:${threadId}:${runId}`),
          threadId,
          text: IDLE_COMPACTION_TEXT,
          attachments: [],
          createdBy: "agent",
          creationSource: "server",
          idleCompaction: "beforeCacheExpires",
          dispatchMode: { type: "start_immediately" },
        });
        yield* clearPendingForRun(threadId, runId);
        return;
      }
    },
    (effect, threadId) =>
      effect.pipe(
        Effect.catch((cause) => Effect.logWarning("idle compaction skipped", { threadId, cause })),
      ),
  );

  const start = Effect.fn("IdleCompactionService.start")(function* () {
    // Keyed by thread: a newer completed run replaces the waiting timer.
    const timers = yield* FiberMap.make<ThreadId>();
    yield* forkParked(
      Effect.gen(function* () {
        if (Option.isSome(pending)) {
          const nowMs = DateTime.toEpochMillis(yield* DateTime.now);
          const restored = yield* pending.value.listPending(nowMs);
          yield* Effect.forEach(
            restored,
            (entry) =>
              FiberMap.run(timers, entry.threadId, compactWhenDue(entry.threadId, entry.runId)),
            { discard: true },
          );
        }
        yield* Stream.runForEach(orchestrator.streamDomainEvents, (event) =>
          event.type === "run.updated" && event.payload.status === "completed"
            ? FiberMap.run(timers, event.threadId, compactWhenDue(event.threadId, event.payload.id))
            : Effect.void,
        );
      }),
    );
  });
  return { start };
});
