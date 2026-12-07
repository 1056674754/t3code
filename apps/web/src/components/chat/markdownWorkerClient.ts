import {
  buildHighlightedDocument,
  type HighlightedLines,
  type HighlightedRoot,
} from "../../lib/incrementalHighlighting";
import {
  applyProjectedBlockDiff,
  serializeWordsOptionsKey,
  type MarkdownProjectedBlock,
  type MarkdownWorkerLane,
  type MarkdownWorkerRequest,
  type MarkdownWorkerResponse,
  type SerializableWordsHastOptions,
  type WorkerSyntaxTheme,
} from "./markdownWorkerProtocol";

export interface WorkerProjectionResult {
  readonly key: string;
  readonly optionsKey: string;
  readonly text: string;
  readonly blocks: ReadonlyArray<MarkdownProjectedBlock>;
}

export type WorkerHighlightResult =
  | { readonly kind: "html"; readonly html: string }
  | { readonly kind: "root"; readonly root: HighlightedRoot };

type WorkerOutcome<T> =
  | { readonly status: "ok"; readonly value: T }
  | { readonly status: "superseded" }
  | { readonly status: "unavailable" };

const SUPERSEDED: WorkerOutcome<never> = { status: "superseded" };
const UNAVAILABLE: WorkerOutcome<never> = { status: "unavailable" };

interface LaneResolver<Payload, T> {
  readonly id: number;
  readonly payload: Payload;
  readonly resolve: (outcome: WorkerOutcome<T>) => void;
}

interface QueuedTask<Payload, T> {
  readonly payload: Payload;
  readonly resolve: (outcome: WorkerOutcome<T>) => void;
}

interface ProjectPayload {
  readonly text: string;
  readonly splitBlocks: boolean;
  readonly options: SerializableWordsHastOptions;
  readonly optionsKey: string;
}

interface HighlightPayload {
  readonly code: string;
  readonly language: string;
  readonly themeName: string;
  readonly customTheme?: WorkerSyntaxTheme | undefined;
  readonly incremental: boolean;
}

interface LaneState<Payload, T> {
  inFlight: LaneResolver<Payload, T> | null;
  queued: QueuedTask<Payload, T> | null;
}

interface ClientHighlightState {
  rootStyle: string | undefined;
  completedLines: HighlightedLines;
}

interface ClientProjectionState {
  key: string;
  optionsKey: string;
  text: string;
  blocks: ReadonlyArray<MarkdownProjectedBlock>;
}

let worker: Worker | null = null;
let workerUnavailable = false;
let nextRequestId = 0;

const projectLanes = new Map<string, LaneState<ProjectPayload, WorkerProjectionResult>>();
const highlightLanes = new Map<string, LaneState<HighlightPayload, WorkerHighlightResult>>();
const projectionStates = new Map<string, ClientProjectionState>();
const highlightStates = new Map<string, ClientHighlightState>();

export function isMarkdownWorkerAvailable(): boolean {
  return !workerUnavailable && typeof Worker === "function";
}

function failAllLanes() {
  workerUnavailable = true;
  if (worker) {
    worker.onmessage = null;
    worker.onerror = null;
    worker.onmessageerror = null;
    worker.terminate();
    worker = null;
  }
  for (const lane of projectLanes.values()) {
    lane.inFlight?.resolve(UNAVAILABLE);
    lane.queued?.resolve(UNAVAILABLE);
  }
  for (const lane of highlightLanes.values()) {
    lane.inFlight?.resolve(UNAVAILABLE);
    lane.queued?.resolve(UNAVAILABLE);
  }
  projectLanes.clear();
  highlightLanes.clear();
  projectionStates.clear();
  highlightStates.clear();
}

function postProject(activeWorker: Worker, key: string, payload: ProjectPayload, id: number) {
  const message: MarkdownWorkerRequest = {
    type: "project",
    id,
    key,
    text: payload.text,
    splitBlocks: payload.splitBlocks,
    options: payload.options,
    optionsKey: payload.optionsKey,
  };
  activeWorker.postMessage(message, []);
}

function postHighlight(activeWorker: Worker, key: string, payload: HighlightPayload, id: number) {
  const message: MarkdownWorkerRequest = {
    type: "highlight",
    id,
    key,
    code: payload.code,
    language: payload.language,
    themeName: payload.themeName,
    customTheme: payload.customTheme,
    incremental: payload.incremental,
  };
  activeWorker.postMessage(message, []);
}

function flushProjectLane(key: string, lane: LaneState<ProjectPayload, WorkerProjectionResult>) {
  if (lane.inFlight !== null) return;
  const next = lane.queued;
  if (next === null) {
    projectLanes.delete(key);
    return;
  }
  lane.queued = null;
  const activeWorker = ensureWorker();
  if (!activeWorker) {
    next.resolve(UNAVAILABLE);
    projectLanes.delete(key);
    return;
  }
  const id = ++nextRequestId;
  lane.inFlight = { id, payload: next.payload, resolve: next.resolve };
  try {
    postProject(activeWorker, key, next.payload, id);
  } catch {
    failAllLanes();
  }
}

function flushHighlightLane(key: string, lane: LaneState<HighlightPayload, WorkerHighlightResult>) {
  if (lane.inFlight !== null) return;
  const next = lane.queued;
  if (next === null) {
    highlightLanes.delete(key);
    return;
  }
  lane.queued = null;
  const activeWorker = ensureWorker();
  if (!activeWorker) {
    next.resolve(UNAVAILABLE);
    highlightLanes.delete(key);
    return;
  }
  const id = ++nextRequestId;
  lane.inFlight = { id, payload: next.payload, resolve: next.resolve };
  try {
    postHighlight(activeWorker, key, next.payload, id);
  } catch {
    failAllLanes();
  }
}

function handleWorkerMessage(event: MessageEvent<MarkdownWorkerResponse>) {
  const response = event.data;
  if (response.type === "project") {
    const lane = projectLanes.get(response.key);
    if (!lane || lane.inFlight?.id !== response.id) return;
    const resolver = lane.inFlight;
    lane.inFlight = null;

    const previous = projectionStates.get(response.key);
    const sameOptions = previous?.optionsKey === response.optionsKey;
    const blocks = applyProjectedBlockDiff(
      sameOptions ? previous.blocks : undefined,
      sameOptions ? response.from : 0,
      response.blocks,
    );
    const nextState: ClientProjectionState = {
      key: response.key,
      optionsKey: response.optionsKey,
      text: resolver.payload.text,
      blocks,
    };
    projectionStates.set(response.key, nextState);
    resolver.resolve({ status: "ok", value: nextState });
    flushProjectLane(response.key, lane);
    return;
  }

  if (response.type === "highlight-html") {
    const lane = highlightLanes.get(response.key);
    if (!lane || lane.inFlight?.id !== response.id) return;
    const resolver = lane.inFlight;
    lane.inFlight = null;
    highlightStates.delete(response.key);
    resolver.resolve({ status: "ok", value: { kind: "html", html: response.html } });
    flushHighlightLane(response.key, lane);
    return;
  }

  if (response.type === "highlight-incremental") {
    const lane = highlightLanes.get(response.key);
    if (!lane || lane.inFlight?.id !== response.id) return;
    const resolver = lane.inFlight;
    lane.inFlight = null;

    const previous = response.reset ? undefined : highlightStates.get(response.key);
    // Keep prior completed line objects untouched so memoized HighlightedLine rows skip reconciliation.
    const completedLines: HighlightedLines = previous
      ? [...previous.completedLines, ...response.stableLines]
      : [...response.stableLines];
    highlightStates.set(response.key, {
      rootStyle: response.rootStyle,
      completedLines,
    });
    const root = buildHighlightedDocument(response.rootStyle, [
      ...completedLines,
      ...response.unstableLines,
    ]);
    resolver.resolve({ status: "ok", value: { kind: "root", root } });
    flushHighlightLane(response.key, lane);
    return;
  }

  if (response.type === "error") {
    if (response.target === "project") {
      const lane = projectLanes.get(response.key);
      if (!lane || lane.inFlight?.id !== response.id) return;
      const resolver = lane.inFlight;
      lane.inFlight = null;
      projectionStates.delete(response.key);
      resolver.resolve(UNAVAILABLE);
      flushProjectLane(response.key, lane);
      return;
    }
    const lane = highlightLanes.get(response.key);
    if (!lane || lane.inFlight?.id !== response.id) return;
    const resolver = lane.inFlight;
    lane.inFlight = null;
    highlightStates.delete(response.key);
    resolver.resolve(UNAVAILABLE);
    flushHighlightLane(response.key, lane);
  }
}

function ensureWorker(): Worker | null {
  if (worker) return worker;
  if (!isMarkdownWorkerAvailable()) return null;
  try {
    worker = new Worker(new URL("./markdown.worker.ts", import.meta.url), {
      type: "module",
    });
  } catch {
    workerUnavailable = true;
    return null;
  }
  worker.onmessage = handleWorkerMessage;
  worker.onerror = () => failAllLanes();
  worker.onmessageerror = () => failAllLanes();
  return worker;
}

function postDispose(target: MarkdownWorkerLane, key: string) {
  if (!worker) return;
  try {
    const message: MarkdownWorkerRequest = { type: "dispose", target, key };
    worker.postMessage(message, []);
  } catch {
    failAllLanes();
  }
}

/**
 * Offloads markdown block-splitting and HAST parsing to the markdown worker with latest-wins
 * deduplication per `key`.
 */
export function projectMarkdownInWorker(input: {
  readonly key: string;
  readonly text: string;
  readonly splitBlocks: boolean;
  readonly options: SerializableWordsHastOptions;
}): Promise<WorkerOutcome<WorkerProjectionResult>> {
  const activeWorker = ensureWorker();
  if (!activeWorker) return Promise.resolve(UNAVAILABLE);

  const optionsKey = serializeWordsOptionsKey(input.options);
  const payload: ProjectPayload = {
    text: input.text,
    splitBlocks: input.splitBlocks,
    options: input.options,
    optionsKey,
  };

  return new Promise<WorkerOutcome<WorkerProjectionResult>>((resolve) => {
    let lane = projectLanes.get(input.key);
    if (!lane) {
      lane = { inFlight: null, queued: null };
      projectLanes.set(input.key, lane);
    }
    if (lane.inFlight !== null) {
      // Latest-wins: drop superseded queued frame so a fast stream never builds a backlog.
      lane.queued?.resolve(SUPERSEDED);
      lane.queued = { payload, resolve };
      return;
    }
    const id = ++nextRequestId;
    lane.inFlight = { id, payload, resolve };
    try {
      postProject(activeWorker, input.key, payload, id);
    } catch {
      failAllLanes();
    }
  });
}

export function disposeMarkdownProjectionInWorker(key: string): void {
  const lane = projectLanes.get(key);
  if (lane) {
    lane.inFlight?.resolve(SUPERSEDED);
    lane.queued?.resolve(SUPERSEDED);
    projectLanes.delete(key);
  }
  projectionStates.delete(key);
  postDispose("project", key);
}

/**
 * Offloads code syntax highlighting (incremental streaming or one-shot HTML) to the markdown
 * worker with latest-wins deduplication per `key`.
 */
export function highlightCodeInWorker(input: {
  readonly key: string;
  readonly code: string;
  readonly language: string;
  readonly themeName: string;
  readonly customTheme?: WorkerSyntaxTheme | undefined;
  readonly incremental: boolean;
}): Promise<WorkerOutcome<WorkerHighlightResult>> {
  const activeWorker = ensureWorker();
  if (!activeWorker) return Promise.resolve(UNAVAILABLE);

  const payload: HighlightPayload = {
    code: input.code,
    language: input.language,
    themeName: input.themeName,
    customTheme: input.customTheme,
    incremental: input.incremental,
  };

  return new Promise<WorkerOutcome<WorkerHighlightResult>>((resolve) => {
    let lane = highlightLanes.get(input.key);
    if (!lane) {
      lane = { inFlight: null, queued: null };
      highlightLanes.set(input.key, lane);
    }
    if (lane.inFlight !== null) {
      lane.queued?.resolve(SUPERSEDED);
      lane.queued = { payload, resolve };
      return;
    }
    const id = ++nextRequestId;
    lane.inFlight = { id, payload, resolve };
    try {
      postHighlight(activeWorker, input.key, payload, id);
    } catch {
      failAllLanes();
    }
  });
}

export function disposeHighlightInWorker(key: string): void {
  const lane = highlightLanes.get(key);
  if (lane) {
    lane.inFlight?.resolve(SUPERSEDED);
    lane.queued?.resolve(SUPERSEDED);
    highlightLanes.delete(key);
  }
  highlightStates.delete(key);
  postDispose("highlight", key);
}
