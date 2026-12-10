import { RunId, type OrchestrationV2TurnItem, type ThreadPullRequestKey } from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import { looksLikeInterimNarration } from "./orchestrationV2Timeline.ts";
import { parseUrl } from "./url.ts";

type AssistantMessagePhase = Extract<
  OrchestrationV2TurnItem,
  { readonly type: "assistant_message" }
>["phase"];

type AssistantMessageDelivery = Extract<
  OrchestrationV2TurnItem,
  { readonly type: "assistant_message" }
>["delivery"];

/** One settled turn in order, reduced to what decides which replies a fold keeps visible. */
export type TurnFoldReplyEntry =
  | {
      readonly kind: "assistant";
      readonly id: string;
      readonly text: string;
      readonly phase?: AssistantMessagePhase;
      readonly delivery?: AssistantMessageDelivery;
    }
  | { readonly kind: "steer" }
  | { readonly kind: "question-answer" }
  | { readonly kind: "interactive-pause" }
  | { readonly kind: "reasoning" }
  | { readonly kind: "work"; readonly toolName?: string | undefined };

type AssistantReply = Extract<TurnFoldReplyEntry, { readonly kind: "assistant" }>;

const RICH_STRUCTURE_RE = /(?:^#{1,6}\s+\S|^```|^\|.+\|\s*$)/m;
const LIST_ITEM_RE = /^\s*(?:[-*+]|\d+\.)\s+\S/gm;

const QUESTION_TOOL_RE = /(?:^|[._:/-])(?:askuserquestion|ask_question)$/i;
const INTERACTIVE_PAUSE_TOOL_RE = /(?:^|[._:/-])(?:askuserquestion|ask_question|request_secret)$/i;
// Tools an agent calls to wait or tidy up after it has already answered.
const HOUSEKEEPING_TOOL_RE =
  /(?:^|[._:/-])(?:watch_pull_request|unwatch_pull_request|link_pull_requests?|link_issue|t3_background_wait|taskstop|manage_task|t3_preview_close|preview_close|device_close|t3_thread_organize)$/i;
const MAX_HOUSEKEEPING_TOOLS = 4;
const MIN_ANSWER_LENGTH = 180;
// Trimmed replies longer than this fail isThinReply (<=260) and isShortInterimNarration (<320)
// and exceed the max 1.5x thin-reply ratio (260 * 1.5 = 390).
export const TURN_FOLD_CLASSIFICATION_TEXT_MAX_CHARS = 400;

function isShortInterimNarration(text: string): boolean {
  return (
    text.length < 320 &&
    !text.includes("\n\n") &&
    !RICH_STRUCTURE_RE.test(text) &&
    !text.match(LIST_ITEM_RE) &&
    looksLikeInterimNarration(text)
  );
}

/** A short sign-off with no headings, code, tables, or real list. */
function isThinReply(text: string): boolean {
  return (
    text.length <= 260 &&
    !RICH_STRUCTURE_RE.test(text) &&
    (text.match(LIST_ITEM_RE)?.length ?? 0) < 2
  );
}

const INTERACTIVE_REQUEST_TYPES: ReadonlySet<OrchestrationV2TurnItem["type"]> = new Set([
  "user_input_request",
  "approval_request",
  "secret_request",
  "link_request",
  "feedback_request",
  "handoff_request",
]);

/** How a non-reply turn item counts between two replies. Anything unlisted is work. */
export function turnItemFoldReplyEntry(
  item:
    | (Pick<OrchestrationV2TurnItem, "type"> & { readonly toolName?: string | null | undefined })
    | undefined,
): TurnFoldReplyEntry {
  if (item?.type === "reasoning") return { kind: "reasoning" };
  if (item !== undefined && INTERACTIVE_REQUEST_TYPES.has(item.type)) {
    return { kind: "interactive-pause" };
  }
  return {
    kind: "work",
    toolName: item?.type === "dynamic_tool" ? (item.toolName ?? undefined) : undefined,
  };
}

function isAsyncAssistantReply(
  entry: TurnFoldReplyEntry,
): entry is AssistantReply & { readonly delivery: "async" } {
  return entry.kind === "assistant" && entry.delivery === "async";
}

/** Index of the turn's terminal assistant reply, excluding mid-turn async notifications. */
export function findTerminalTurnFoldAssistantIndex(
  entries: ReadonlyArray<TurnFoldReplyEntry>,
): number {
  return entries.findLastIndex((entry) => entry.kind === "assistant" && entry.delivery !== "async");
}

/**
 * Replies that immediately answered a mid-turn steer and were followed by another reply,
 * matching zen-mode steer-answer retention across server and clients.
 */
export function selectTurnFoldSteerAnswerIds(
  entries: ReadonlyArray<TurnFoldReplyEntry>,
  options?: { readonly includeConfirmingReply?: boolean },
): ReadonlySet<string> {
  const ids = new Set<string>();
  let awaitingReply = false;
  let candidate: string | null = null;
  for (const entry of entries) {
    if (entry.kind === "reasoning" || isAsyncAssistantReply(entry)) continue;
    const reply = entry.kind === "assistant" ? entry : null;
    if (candidate !== null && reply !== null) {
      ids.add(candidate);
      if (options?.includeConfirmingReply === true) ids.add(reply.id);
    }
    candidate = null;
    if (entry.kind === "steer") {
      awaitingReply = true;
    } else if (reply !== null && awaitingReply) {
      candidate = reply.id;
      awaitingReply = false;
    }
  }
  return ids;
}

type NotificationItem = Extract<OrchestrationV2TurnItem, { readonly type: "notification" }>;

/** A client's timeline, read just far enough to find runs that only waited. */
export interface ParkedRunTimeline<Entry extends { readonly id: string }> {
  /** Entries in order, after tool visibility filtering. */
  readonly entries: ReadonlyArray<Entry>;
  /** Whether a prompt or a notification starts a new response at this entry. */
  readonly startsResponse: (entry: Entry) => boolean;
  readonly runId: (entry: Entry) => RunId | null;
  /** The notification that starts a response. Null for a prompt. */
  readonly wake: (entry: Entry) => NotificationItem | null;
  /** The message an entry shows, with the text the client restored. Null for anything else. */
  readonly reply: (entry: Entry) => {
    readonly message: {
      readonly role: string;
      readonly text: string;
      readonly streaming: boolean;
      readonly attachments?: ReadonlyArray<unknown> | undefined;
    };
    readonly item: OrchestrationV2TurnItem | undefined;
  } | null;
  readonly isWorking: (runId: RunId) => boolean;
  /** The per-run folds, which already decide what each run shows. */
  readonly folds: Iterable<{
    readonly runId: RunId;
    readonly hiddenEntryIds: ReadonlySet<string>;
  }>;
  /** Visits the items before tool visibility filtering: a hidden launch still links two runs. */
  readonly eachSourceItem: (visit: (item: OrchestrationV2TurnItem) => void) => void;
}

/** Adjacent runs that fold into one row above the reply of the last one. */
export interface ParkedRunGroup<Entry> {
  /** The group row's key, apart from the folds of the runs inside it. */
  readonly runId: RunId;
  /** The runs inside, whose own fold rows the closed group stands in for. */
  readonly runIds: ReadonlyArray<RunId>;
  readonly hiddenEntryIds: ReadonlySet<string>;
  /** The prompt or notification that started the first run. Nothing here answers it, so it stays. */
  readonly boundary: Entry;
  /** The first run's first entry, where the group row goes. */
  readonly anchor: Entry;
  readonly lastHidden: Entry;
  /** The last entry of the last run. */
  readonly last: Entry;
}

const WORD = String.raw`[^\s,;]+`;
const CODE = "`[^`]+`";
// The status ends on what the run waits on, so a report that goes on does not match. The words
// in between stop at "before", "after", and "because". Only "before" may follow, with a step
// from NEXT_STEP.
// "Waiting on CI.", "Awaiting the last two checks (`Lint`, `Test`).", "Watching it for review bots."
const WAITING_ON_RE =
  /(?:I'm |I am )?(?:now |still )?(?:waiting (?:on|for)|awaiting|watching (?:\S+ ){1,2}for) (?:(?! (?:before|after|because) )[^,;])*?\b(?:review(?:er)?s?|confirmation|approval|CI|checks?|bots?|results?|(?:sub)?agents?|round \d+)(?: \(`[^)]*\))?/;
// "merging", "filing the PR", "starting the review loop"
const NEXT_STEP = String.raw`(?:starting|opening|filing|pushing|merging)(?: (?:${WORD} ){0,5}?(?:review(?: loop)?|round \d+|PR|pull request))?`;
// The one clause that may lead the status. Each is a whole routine step on the pull request or
// good news from its review, so a clause that goes on to say what else happened does not match.
const ROUTINE_UPDATES = [
  // "Opened #7", "Opened [#7](https://example.com/7)"
  String.raw`opened (?:#\d+|\[#\d+\]\(\S+\))`,
  // "Pushed a fix", "Applied the fixes", "Pushed `1a2b3c4`", "Rebased onto main"
  `(?:pushed|applied) (?:(?:a|an|the) (?:fix(?:es)?|update)|${CODE})`,
  String.raw`rebased onto \S+`,
  // "Ignored the superseded `Check` failure"
  `ignored (?:a |the )?superseded (?:${WORD} ){0,2}(?:failures?|checks?)`,
  // "Checks passed", "The reviewer approved in round 2"
  String.raw`(?:the )?(?:(?:tests?|checks?|CI) passed|reviewers? approved)(?: in round \d+)?`,
  // "Opus confirmed after the regex fix", once `isParkingNote` finds the name in the run's wake.
  String.raw`(?<reviewer>${WORD}(?: ${WORD}){0,2}) (?:approved|confirmed)(?: in round \d+| after (?:${WORD} ){0,2}fix(?:es)?)?`,
];
const PARKING_NOTE_RE = new RegExp(
  String.raw`^(?:(?:${ROUTINE_UPDATES.join("|")})(?:; | and ))?${WAITING_ON_RE.source}(?: to \w+| before ${NEXT_STEP}(?: and ${NEXT_STEP})?)?\.?$`,
  "i",
);
// A second sentence is a report of its own. A question, a warning, an image, or a note to the
// reader is for the user.
const NEEDS_READER_RE =
  /[\n?⚠]|[.!]\s+\S|!\[[^\]]*\]\(|\b(?:warning|caution|do not|don't|you(?:rs?)?)\b/i;
const WATCH_PULL_REQUEST_TOOL_RE = /(?:^|[._:/-])watch_pull_request$/i;

/**
 * A one-sentence status that only says what the agent waits on. English only, and a guess from
 * the wording: a report phrased like a status still matches. `wake` is what started the run.
 */
function isParkingNote(text: string, wake: NotificationItem | null): boolean {
  const trimmed = text.trim();
  if (!isThinReply(trimmed) || NEEDS_READER_RE.test(trimmed)) return false;
  const match = PARKING_NOTE_RE.exec(trimmed);
  if (match === null) return false;
  const reviewer = match.groups?.reviewer;
  // "Data loss confirmed" is a finding. A name is a reviewer only when the child that just
  // reported to this run carries it.
  return (
    reviewer === undefined ||
    (wake !== null &&
      wake.outcome === "completed" &&
      (wake.source.kind === "delegated_task" || wake.source.kind === "subagent") &&
      wake.summary.toLowerCase().includes(reviewer.toLowerCase()))
  );
}

function pullRequestWatches(wake: NotificationItem | null) {
  if (wake?.source.kind !== "monitor") return [];
  return [wake.source.pullRequest, ...(wake.source.otherPullRequests ?? [])].flatMap((stamp) =>
    stamp === undefined
      ? []
      : [
          {
            stamp,
            key: `${stamp.host}\n${stamp.repository}\n${stamp.number}\n${stamp.watchStartedAt}`,
            startedAt: Date.parse(stamp.watchStartedAt),
          },
        ],
  );
}

/** Whether a watch call's input gives the URL of this pull request. Any other input names none. */
function watchCallNames(input: unknown, { host, repository, number }: ThreadPullRequestKey) {
  const url =
    typeof input === "object" && input !== null && "url" in input && typeof input.url === "string"
      ? parseUrl(input.url)
      : null;
  if (url === null) return false;
  // Hosts shape the path differently, so it has to start with the repository and end on the number.
  const path = url.pathname.toLowerCase().replace(/\/$/, "");
  return url.hostname === host && path.startsWith(`/${repository}/`) && path.endsWith(`/${number}`);
}

/** A child launch, or a finished call that started a pull request watch. */
function startsWaitedWork(item: OrchestrationV2TurnItem): boolean {
  return (
    item.type === "subagent" ||
    (item.type === "dynamic_tool" &&
      item.status === "completed" &&
      item.toolName !== null &&
      WATCH_PULL_REQUEST_TOOL_RE.test(item.toolName))
  );
}

/**
 * Whether the run started all the work `wake` reports: it launched every delegated task or the
 * child, and each pull request watch either woke it too or started in its watch call for that
 * pull request.
 * A batch with one part from elsewhere is not this run's to hide.
 */
function runStartedNotifiedWork(
  wake: NotificationItem,
  launches: ReadonlyArray<OrchestrationV2TurnItem>,
  previousWake: NotificationItem | null,
): boolean {
  const { source } = wake;
  if (source.kind === "delegated_task" && source.taskIds.length > 0) {
    return source.taskIds.every((taskId) =>
      launches.some((item) => item.type === "subagent" && item.subagentId === taskId),
    );
  }
  if (source.kind === "delegated_task" || source.kind === "subagent") {
    return launches.some(
      (item) => item.type === "subagent" && item.childThreadId === source.childThreadId,
    );
  }
  const watches = pullRequestWatches(wake);
  const previousWatches = new Set(pullRequestWatches(previousWake).map((watch) => watch.key));
  return (
    watches.length > 0 &&
    watches.every(
      (watch) =>
        previousWatches.has(watch.key) ||
        // A watch's start time falls inside the call that started it. Calls for two pull requests
        // can overlap, so the call has to name this one.
        launches.some(
          (item) =>
            item.type === "dynamic_tool" &&
            item.startedAt !== null &&
            item.completedAt !== null &&
            watch.startedAt >= DateTime.toEpochMillis(item.startedAt) &&
            watch.startedAt <= DateTime.toEpochMillis(item.completedAt) &&
            watchCallNames(item.input, watch.stamp),
        ),
    )
  );
}

/**
 * Groups adjacent runs where each run but the last only parked on the next: it shows nothing
 * but a one-sentence waiting note, it started the work the next notification reports, and the
 * woken run has a reply to show. The last run keeps its own reply. Matching is best effort: a
 * run without that proof stays out, but a report worded like a waiting note can still fold.
 */
export function deriveParkedRunGroups<Entry extends { readonly id: string }>(
  timeline: ParkedRunTimeline<Entry>,
): ReadonlyArray<ParkedRunGroup<Entry>> {
  const { entries } = timeline;
  const starts: number[] = [];
  let woken = false;
  for (let index = 0; index < entries.length; index += 1) {
    const entry = entries[index]!;
    if (!timeline.startsResponse(entry)) continue;
    starts.push(index);
    woken ||= timeline.wake(entry) !== null;
  }
  // Only a notification ends a wait, so a thread without one has nothing to group.
  if (!woken) return [];

  const responsesByRunId = new Map<RunId, number>();
  for (const start of starts) {
    const runId = timeline.runId(entries[start]!);
    if (runId !== null) responsesByRunId.set(runId, (responsesByRunId.get(runId) ?? 0) + 1);
  }
  // The rest runs only next to a notification, so a thread with few of them stays cheap.
  let hiddenByRunId: Map<RunId, ReadonlySet<string>> | undefined;
  let launchesByRunId: Map<RunId, OrchestrationV2TurnItem[]> | undefined;
  const launchesOf = (runId: RunId) => {
    if (launchesByRunId === undefined) {
      const byRunId = new Map<RunId, OrchestrationV2TurnItem[]>();
      timeline.eachSourceItem((item) => {
        if (item.runId === null || !startsWaitedWork(item)) return;
        const launches = byRunId.get(item.runId);
        if (launches) launches.push(item);
        else byRunId.set(item.runId, [item]);
      });
      launchesByRunId = byRunId;
    }
    return launchesByRunId.get(runId) ?? [];
  };

  /** What a settled response shows with its own fold closed. Null while it works or shares a run. */
  const readResponse = (response: number) => {
    const start = starts[response]!;
    const end = starts[response + 1] ?? entries.length;
    const runId = timeline.runId(entries[start]!);
    if (runId === null || responsesByRunId.get(runId) !== 1 || timeline.isWorking(runId)) {
      return null;
    }
    hiddenByRunId ??= new Map(
      Array.from(timeline.folds, (fold) => [fold.runId, fold.hiddenEntryIds]),
    );
    const hidden = hiddenByRunId.get(runId);
    let shown = 0;
    let ownRun = true;
    let answer: ReturnType<typeof timeline.reply> = null;
    for (let index = start + 1; index < end; index += 1) {
      const entry = entries[index]!;
      // An entry from another run is context the note needs.
      ownRun &&= timeline.runId(entry) === runId;
      if (hidden?.has(entry.id)) continue;
      shown += 1;
      const reply = timeline.reply(entry);
      if (
        reply?.message.role === "assistant" &&
        !reply.message.streaming &&
        reply.message.text.trim() !== ""
      ) {
        answer = reply;
      }
    }
    // An explicit final answer stays out on purpose, even when it reads like a waiting note.
    const parked =
      answer !== null &&
      shown === 1 &&
      ownRun &&
      (answer.message.attachments?.length ?? 0) === 0 &&
      answer.item?.type === "assistant_message" &&
      answer.item.phase === undefined &&
      answer.item.delivery !== "async" &&
      isParkingNote(answer.message.text, timeline.wake(entries[start]!));
    return { runId, start, end, hidden, answered: answer !== null, parked };
  };
  const responses = new Map<number, ReturnType<typeof readResponse>>();
  const responseAt = (response: number) => {
    let read = responses.get(response);
    if (read === undefined) responses.set(response, (read = readResponse(response)));
    return read;
  };

  const parksOnNext = (response: number): boolean => {
    const wake = timeline.wake(entries[starts[response + 1]!]!);
    // `status` is delivery. A notification still arriving belongs to live work.
    if (wake?.status !== "completed") return false;
    // A failed, cancelled, or unknown outcome is news, whatever the same work reports later.
    if (wake.outcome !== "completed" && wake.outcome !== "updated") return false;
    const run = responseAt(response);
    return (
      run !== null &&
      run.parked &&
      responseAt(response + 1)?.answered === true &&
      runStartedNotifiedWork(wake, launchesOf(run.runId), timeline.wake(entries[run.start]!))
    );
  };

  const groups: Array<ParkedRunGroup<Entry>> = [];
  let endResponse: number | null = null;
  for (let response = starts.length - 2; response >= 0; response -= 1) {
    const parks = parksOnNext(response);
    if (parks) endResponse ??= response + 1;
    if (endResponse !== null && (!parks || response === 0)) {
      const startResponse = parks ? response : response + 1;
      const first = responseAt(startResponse)!;
      const last = responseAt(endResponse)!;
      const hiddenEntryIds = new Set<string>();
      let lastHidden = entries[first.start + 1]!;
      for (let index = first.start + 1; index < last.end; index += 1) {
        const entry = entries[index]!;
        // The last run keeps what its own fold shows.
        if (index > last.start && last.hidden?.has(entry.id) !== true) continue;
        hiddenEntryIds.add(entry.id);
        lastHidden = entry;
      }
      const runIds: RunId[] = [];
      for (let inner = startResponse; inner <= endResponse; inner += 1) {
        runIds.push(responseAt(inner)!.runId);
      }
      groups.push({
        runId: RunId.make(`${first.runId}:parked`),
        runIds,
        hiddenEntryIds,
        boundary: entries[first.start]!,
        anchor: entries[first.start + 1]!,
        lastHidden,
        last: entries[last.end - 1]!,
      });
      endResponse = null;
    }
  }
  return groups;
}

function toolMatches(entry: TurnFoldReplyEntry, pattern: RegExp): boolean {
  return entry.kind === "work" && entry.toolName !== undefined && pattern.test(entry.toolName);
}

/** The reply reached by walking back from `index` past reasoning and whatever `skip` accepts. */
function replyBefore(
  entries: ReadonlyArray<TurnFoldReplyEntry>,
  index: number,
  skip: (entry: TurnFoldReplyEntry) => boolean,
): AssistantReply | null {
  for (let cursor = index - 1; cursor >= 0; cursor -= 1) {
    const entry = entries[cursor]!;
    if (entry.kind === "reasoning" || skip(entry)) continue;
    return entry.kind === "assistant" ? entry : null;
  }
  return null;
}

/**
 * Replies a collapsed turn keeps visible besides its last one: mid-turn async
 * notifications, the reply before an answered question, the reply a steer
 * responded to, and the answer a short sign-off followed.
 */
export function selectRetainedTurnFoldAssistantIds(
  entries: ReadonlyArray<TurnFoldReplyEntry>,
): ReadonlySet<string> {
  const retained = new Set<string>();
  for (const [index, entry] of entries.entries()) {
    if (isAsyncAssistantReply(entry)) {
      retained.add(entry.id);
      continue;
    }
    if (entry.kind === "question-answer") {
      const reply = replyBefore(
        entries,
        index,
        (skipped) => isAsyncAssistantReply(skipped) || toolMatches(skipped, QUESTION_TOOL_RE),
      );
      if (reply !== null && reply.phase !== "commentary") retained.add(reply.id);
    }
    if (entry.kind === "steer") {
      let crossedPause = false;
      const reply = replyBefore(entries, index, (skipped) => {
        if (isAsyncAssistantReply(skipped)) return true;
        const pause =
          skipped.kind === "interactive-pause" ||
          skipped.kind === "question-answer" ||
          toolMatches(skipped, INTERACTIVE_PAUSE_TOOL_RE);
        crossedPause ||= pause;
        return pause;
      });
      if (reply === null || reply.phase === "commentary") continue;
      const text = reply.text.trim();
      if (crossedPause || (text.length >= 120 && !isShortInterimNarration(text))) {
        retained.add(reply.id);
      }
    }
  }

  const terminalIndex = findTerminalTurnFoldAssistantIndex(entries);
  const terminal = entries[terminalIndex];
  if (terminal?.kind !== "assistant") return retained;
  const terminalText = terminal.text.trim();
  if (!isThinReply(terminalText)) return retained;
  let housekeepingTools = 0;
  const reply = replyBefore(entries, terminalIndex, (skipped) => {
    if (skipped.kind === "assistant") {
      return isAsyncAssistantReply(skipped) || skipped.text.trim().length < MIN_ANSWER_LENGTH;
    }
    if (!toolMatches(skipped, HOUSEKEEPING_TOOL_RE)) return false;
    housekeepingTools += 1;
    return housekeepingTools <= MAX_HOUSEKEEPING_TOOLS;
  });
  if (reply === null || reply.phase !== undefined) return retained;
  const text = reply.text.trim();
  if (text.length >= terminalText.length * 1.5 && !isShortInterimNarration(text)) {
    retained.add(reply.id);
  }
  return retained;
}
