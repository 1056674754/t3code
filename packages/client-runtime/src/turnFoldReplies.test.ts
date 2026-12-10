import {
  MessageId,
  NodeId,
  ProviderDriverKind,
  ProviderInstanceId,
  RunId,
  ThreadId,
  TurnItemId,
  type OrchestrationV2TurnItem,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import { describe, expect, it } from "vite-plus/test";

import {
  deriveParkedRunGroups,
  findTerminalTurnFoldAssistantIndex,
  selectRetainedTurnFoldAssistantIds,
  selectTurnFoldSteerAnswerIds,
  type TurnFoldReplyEntry,
} from "./turnFoldReplies.ts";

describe("turnFoldReplies", () => {
  it("keeps the assistant context immediately before an answered question", () => {
    const entries: TurnFoldReplyEntry[] = [
      { kind: "assistant", id: "early", text: "Checking the codebase." },
      { kind: "work" },
      {
        kind: "assistant",
        id: "context",
        text: "The pin icon is just the hover button on the highlighted row.",
      },
      { kind: "reasoning" },
      { kind: "work", toolName: "AskUserQuestion" },
      { kind: "question-answer" },
      { kind: "work" },
      { kind: "assistant", id: "final", text: "Sol round 2 is running." },
    ];
    expect([...selectRetainedTurnFoldAssistantIds(entries)]).toEqual(["context"]);
  });

  describe("a short sign-off after an answer", () => {
    const answer = {
      kind: "assistant",
      id: "answer",
      text: "Closed #25391, #24213, and #16016 as fixed, plus #16252 since it no longer occurs, each with a reason comment; #25623 was already closed, and #25632 is now updated with main merged in at 0a511f7.",
    } as const;
    const watch = { kind: "work", toolName: "mcp__t3-code__watch_pull_request" } as const;
    const retained = (...entries: TurnFoldReplyEntry[]) => [
      ...selectRetainedTurnFoldAssistantIds([
        ...entries,
        { kind: "assistant", id: "final", text: "Watching #25632." },
      ]),
    ];

    it("keeps the answer when only housekeeping separates them", () => {
      expect(retained(answer, watch)).toEqual(["answer"]);
      expect(retained(answer, { kind: "reasoning" })).toEqual(["answer"]);
      expect(
        retained(answer, watch, { kind: "assistant", id: "note", text: "The watch is on." }),
      ).toEqual(["answer"]);
      expect(
        retained({ ...answer, text: `Let me know if you want changes. ${answer.text}` }, watch),
      ).toEqual(["answer"]);
      expect(
        retained({ ...answer, text: `Now I'm confident the fix is right. ${answer.text}` }, watch),
      ).toEqual(["answer"]);
      // A long structured reply is an answer even when it opens like a progress note.
      expect(
        retained(
          {
            ...answer,
            text: `I'm reviewing the diff. Findings:\n\n- **Finding 1:** ${answer.text}\n- **Finding 2:** ${answer.text}`,
          },
          watch,
        ),
      ).toEqual(["answer"]);
    });
    it("excludes delivery=async messages from terminal selection and keeps them inline", () => {
      const asyncNote: TurnFoldReplyEntry = {
        kind: "assistant",
        id: "async-note",
        text: "Background job finished.",
        delivery: "async",
      };
      // Trailing async notification does not displace the non-async thin sign-off as terminal,
      // so the substantive answer before the sign-off is still retained alongside the async note.
      const withTrailingAsync: TurnFoldReplyEntry[] = [
        answer,
        watch,
        { kind: "assistant", id: "final", text: "Watching #25632." },
        asyncNote,
      ];
      expect(findTerminalTurnFoldAssistantIndex(withTrailingAsync)).toBe(2);
      expect([...selectRetainedTurnFoldAssistantIds(withTrailingAsync)]).toEqual([
        "async-note",
        "answer",
      ]);

      // When the only assistant message is async, there is no terminal reply boundary.
      const onlyAsync: TurnFoldReplyEntry[] = [{ kind: "work" }, asyncNote];
      expect(findTerminalTurnFoldAssistantIndex(onlyAsync)).toBe(-1);
      expect([...selectRetainedTurnFoldAssistantIds(onlyAsync)]).toEqual(["async-note"]);

      // Async notifications between steer and steer replies do not break steer-answer detection.
      const steeredWithAsync: TurnFoldReplyEntry[] = [
        { kind: "steer" },
        asyncNote,
        { kind: "assistant", id: "steer-ans", text: "Handled steer." },
        { kind: "assistant", id: "confirm", text: "All set." },
      ];
      expect([...selectTurnFoldSteerAnswerIds(steeredWithAsync)]).toEqual(["steer-ans"]);
      expect([
        ...selectTurnFoldSteerAnswerIds(steeredWithAsync, { includeConfirmingReply: true }),
      ]).toEqual(["steer-ans", "confirm"]);
    });
  });
});

describe("deriveParkedRunGroups", () => {
  type Wake = Extract<OrchestrationV2TurnItem, { readonly type: "notification" }>;
  /** One response: what woke it, the launches tool visibility hides, and the one reply it shows. */
  interface Run {
    readonly wake: Wake | null;
    readonly items: ReadonlyArray<OrchestrationV2TurnItem>;
    readonly settled: boolean;
    readonly note: string | null;
    readonly phase?: "final_answer";
  }
  const at = (second: number) => `2026-01-01T00:00:${String(second).padStart(2, "0")}.000Z`;
  const base = (id: string, second: number) => ({
    id: TurnItemId.make(id),
    threadId: ThreadId.make("thread"),
    runId: RunId.make("run"),
    nodeId: null,
    providerThreadId: null,
    providerTurnId: null,
    nativeItemRef: null,
    parentItemId: null,
    ordinal: second,
    status: "completed" as const,
    title: null,
    startedAt: DateTime.makeUnsafe(at(second)),
    completedAt: DateTime.makeUnsafe(at(second + 2)),
    updatedAt: DateTime.makeUnsafe(at(second + 2)),
  });
  const child = (id: string): OrchestrationV2TurnItem => ({
    ...base(id, 1),
    type: "subagent",
    subagentId: NodeId.make(id),
    origin: "app_owned",
    driver: ProviderDriverKind.make("codex"),
    providerInstanceId: ProviderInstanceId.make("codex"),
    childThreadId: null,
    prompt: "Review",
    result: "Approved",
  });
  const watchCall: OrchestrationV2TurnItem = {
    ...base("watch", 30),
    type: "dynamic_tool",
    toolName: "mcp__t3-code__watch_pull_request",
    input: { url: "https://github.com/t3/code/pull/7" },
  };
  const wake = (
    source: Wake["source"],
    outcome: Wake["outcome"] = "completed",
    status: Wake["status"] = "completed",
  ): Wake => ({
    ...base("wake", 40),
    status,
    type: "notification",
    source,
    outcome,
    summary: "Finished",
  });
  const taskDone = (...taskIds: string[]) =>
    wake({ kind: "delegated_task", taskIds: taskIds.map((id) => NodeId.make(id)) });
  const stamp = (number: number, watchStartedAt: string) => ({
    host: "github.com",
    repository: "t3/code",
    number,
    watchStartedAt,
    headSha: null,
  });
  const watchWake = (watchStartedAt = at(31), outcome: Wake["outcome"] = "completed") =>
    wake({ kind: "monitor", pullRequest: stamp(7, watchStartedAt) }, outcome);
  const run = (entry: Partial<Run> = {}): Run => ({
    wake: null,
    items: [],
    settled: true,
    note: null,
    ...entry,
  });
  const selectParkedRunGroups = (runs: ReadonlyArray<Run>) => {
    const runIds = runs.map((_, index) => RunId.make(`run-${index}`));
    const rows = runs.flatMap((entry, index) => [
      { id: `start-${index}`, index, starts: true },
      ...(entry.note === null ? [] : [{ id: `reply-${index}`, index, starts: false }]),
    ]);
    return deriveParkedRunGroups<(typeof rows)[number]>({
      entries: rows,
      startsResponse: (row) => row.starts,
      runId: (row) => runIds[row.index]!,
      wake: (row) => (row.starts ? runs[row.index]!.wake : null),
      reply: (row) => {
        const { note, phase } = runs[row.index]!;
        if (row.starts || note === null) return null;
        return {
          message: { role: "assistant", text: note, streaming: false },
          item: {
            ...base(row.id, 0),
            type: "assistant_message",
            messageId: MessageId.make(row.id),
            text: note,
            streaming: false,
            ...(phase ? { phase } : {}),
          },
        };
      },
      isWorking: (runId) => !runs[runIds.indexOf(runId)]!.settled,
      folds: [],
      eachSourceItem: (visit) =>
        runs.forEach((entry, index) =>
          entry.items.forEach((item) => visit({ ...item, runId: runIds[index]! })),
        ),
    }).map((group) => ({
      start: runIds.indexOf(group.runIds[0]!),
      end: runIds.indexOf(group.runIds.at(-1)!),
      hidden: [...group.hiddenEntryIds],
    }));
  };
  const waiting = "Waiting on the review before filing the pull request.";
  const report = "### Ready to merge\n\nAll checks pass.";

  it("groups a chain of waits on a child, a new watch, and a routine update from it", () => {
    expect(
      selectParkedRunGroups([
        run({ note: report }),
        run({ items: [child("review")], note: waiting }),
        run({
          wake: taskDone("review"),
          items: [watchCall],
          note: "Opened #7 and watching it for checks.",
        }),
        run({ wake: watchWake(at(31), "updated"), note: "Pushed a fix; awaiting the new checks." }),
        run({ wake: watchWake(), note: report }),
        run({ note: report }),
      ]),
    ).toEqual([
      {
        start: 1,
        end: 4,
        hidden: ["reply-1", "start-2", "reply-2", "start-3", "reply-3", "start-4"],
      },
    ]);
  });

  it("keeps a merge conflict in view when the same watch passes later", () => {
    expect(
      selectParkedRunGroups([
        run({ items: [watchCall], note: waiting }),
        run({
          wake: { ...watchWake(at(31), "failed"), summary: "#7: merge conflict" },
          note: "Rebased onto main; awaiting the new checks.",
        }),
        run({ wake: watchWake(), note: report }),
      ]),
    ).toEqual([{ start: 1, end: 2, hidden: ["reply-1", "start-2"] }]);
  });

  it.each<[string, Run, Run]>([
    [
      "a late report from an older run's child",
      run({ items: [child("round-eight")], note: waiting }),
      run({ wake: taskDone("round-five"), note: report }),
    ],
    [
      "a watch the run did not start",
      run({ items: [watchCall], note: waiting }),
      run({ wake: watchWake(at(50)), note: report }),
    ],
    [
      "a batch that also reports a child from elsewhere",
      run({ items: [child("review")], note: waiting }),
      run({ wake: taskDone("review", "round-five"), note: report }),
    ],
    [
      "a batch that also covers a watch from elsewhere",
      run({ items: [watchCall], note: waiting }),
      run({
        wake: wake({
          kind: "monitor",
          pullRequest: stamp(7, at(31)),
          // Started in the same moment by a call this run did not make.
          otherPullRequests: [stamp(8, at(31))],
        }),
        note: report,
      }),
    ],
    [
      "a notification with no source to match",
      run({ items: [child("review")], note: waiting }),
      run({ wake: wake({ kind: "background_task" }), note: report }),
    ],
    [
      "a notification still arriving",
      run({ items: [child("review")], note: waiting }),
      run({ wake: wake(taskDone("review").source, "completed", "running"), note: report }),
    ],
    [
      "a wait whose notification got no reply",
      run({ items: [child("review")], note: waiting }),
      run({ wake: taskDone("review"), note: " " }),
    ],
    [
      "an explicit final answer",
      run({ items: [child("review")], note: waiting, phase: "final_answer" }),
      run({ wake: taskDone("review"), note: report }),
    ],
    [
      "a woken run still working",
      run({ items: [child("review")], note: waiting }),
      run({ wake: taskDone("review"), settled: false, note: report }),
    ],
    ...[
      "The crash is caused by watching deleted files.",
      "Pushed a fix that deleted 1,200 rows; waiting on the review.",
      "Waiting on the review after bypassing the required checks.",
      "Waiting on your approval before merging.",
      "Data loss confirmed; waiting on the review.",
    ].map((note): [string, Run, Run] => [
      `a reply the user needs: ${JSON.stringify(note.slice(0, 40))}`,
      run({ items: [child("review")], note }),
      run({ wake: taskDone("review"), note: report }),
    ]),
  ])("leaves %s in view", (_name, parked, woken) => {
    expect(selectParkedRunGroups([parked, woken])).toEqual([]);
  });
});
