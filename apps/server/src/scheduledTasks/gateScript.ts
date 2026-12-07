import {
  DEFAULT_SCHEDULED_TASK_GATE_TIMEOUT_SECONDS,
  type ScheduledTaskGateOutcome,
  type ScheduledTaskId,
} from "@t3tools/contracts";
import { splitsSurrogatePair } from "@t3tools/shared/assistantCitations";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { collectUint8StreamText } from "@t3tools/provider-core/server/collectStreamText";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Result from "effect/Result";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

const MAX_GATE_STREAM_BYTES = 16 * 1024;
const MAX_GATE_OUTPUT_CHARS = 8 * 1024;
const MAX_GATE_PREVIEW_CHARS = 240;
const MAX_GATE_STATE_BYTES = 64 * 1024;
const FORCE_KILL_AFTER = Duration.seconds(3);

interface RunGateScriptInput {
  readonly taskId: ScheduledTaskId;
  readonly script: string;
  readonly cwd: string;
  readonly timeoutSeconds?: number | null | undefined;
  readonly previousStateJson: string | null;
}

export interface GateScriptResult {
  readonly outcome: ScheduledTaskGateOutcome;
  readonly exitCode: number | null;
  readonly timedOut: boolean;
  readonly output: string;
  readonly outputPreview: string | null;
  readonly nextStateJson: string | null;
  readonly stateUpdated: boolean;
}

function truncateText(text: string, maxChars: number, suffix = "…"): string {
  if (text.length <= maxChars) return text;
  const cut = Math.max(0, maxChars - suffix.length);
  const safeCut = splitsSurrogatePair(text, cut) ? Math.max(0, cut - 1) : cut;
  return `${text.slice(0, safeCut)}${suffix}`;
}

function buildOutputPreview(output: string): string | null {
  const normalized = output.replace(/\s+/g, " ").trim();
  if (normalized.length === 0) return null;
  return truncateText(normalized, MAX_GATE_PREVIEW_CHARS);
}

function normalizeGateStateJson(raw: string): string | null {
  if (raw.trim().length === 0 || Buffer.byteLength(raw, "utf8") > MAX_GATE_STATE_BYTES) {
    return null;
  }
  try {
    const parsed: unknown = JSON.parse(raw);
    const normalized = JSON.stringify(parsed);
    return normalized ?? null;
  } catch {
    return null;
  }
}

export function formatPromptWithGateOutput(prompt: string, gate: GateScriptResult): string {
  const exitAttr = gate.timedOut
    ? "timeout"
    : gate.exitCode === null
      ? "error"
      : String(gate.exitCode);
  const body = truncateText(gate.output, MAX_GATE_OUTPUT_CHARS, "\n…[truncated]");
  return `<gate_output exit_code="${exitAttr}">\n${body}\n</gate_output>\n\n${prompt}`;
}

function shellCommandForGateScript(
  script: string,
  isWindows: boolean,
  comspec: string | undefined,
): {
  readonly command: string;
  readonly args: ReadonlyArray<string>;
} {
  if (isWindows) {
    return {
      command: comspec || "cmd.exe",
      args: ["/d", "/s", "/c", script],
    };
  }
  return {
    command: "/bin/sh",
    args: ["-c", script],
  };
}

export const runGateScript = Effect.fn("ScheduledTaskService.runGateScript")(function* (
  input: RunGateScriptInput,
) {
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const isWindows = yield* HostProcess.isWindows;
  const hostEnvironment = yield* HostProcess.Environment;
  const timeoutSeconds = input.timeoutSeconds ?? DEFAULT_SCHEDULED_TASK_GATE_TIMEOUT_SECONDS;

  const program: Effect.Effect<GateScriptResult, never> = Effect.scoped(
    Effect.gen(function* () {
      const tempDir = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-gate-state-" });
      const stateFilePath = path.join(tempDir, "state.json");
      if (input.previousStateJson !== null) {
        yield* fileSystem.writeFileString(stateFilePath, input.previousStateJson);
      }

      const { command, args } = shellCommandForGateScript(
        input.script,
        isWindows,
        hostEnvironment.COMSPEC,
      );
      const execute = Effect.scoped(
        Effect.gen(function* () {
          const child = yield* spawner.spawn(
            ChildProcess.make(command, args, {
              cwd: input.cwd,
              env: {
                T3_GATE_STATE_FILE: stateFilePath,
                T3_SCHEDULED_TASK_ID: input.taskId,
              },
              extendEnv: true,
              stdin: "ignore",
              forceKillAfter: FORCE_KILL_AFTER,
            }),
          );
          const [stdout, stderr, exitCode] = yield* Effect.all(
            [
              collectUint8StreamText({
                stream: child.stdout,
                maxBytes: MAX_GATE_STREAM_BYTES,
                truncatedMarker: "\n…[truncated]",
              }),
              collectUint8StreamText({
                stream: child.stderr,
                maxBytes: MAX_GATE_STREAM_BYTES,
                truncatedMarker: "\n…[truncated]",
              }),
              child.exitCode,
            ],
            { concurrency: "unbounded" },
          );
          return {
            stdout: stdout.text,
            stderr: stderr.text,
            exitCode: Number(exitCode),
          };
        }),
      );

      const timed = yield* execute.pipe(
        Effect.timeoutOption(Duration.seconds(timeoutSeconds)),
        Effect.result,
      );

      if (Result.isFailure(timed)) {
        const message =
          timed.failure instanceof Error ? timed.failure.message : String(timed.failure);
        const output = `Gate script failed to run: ${message}`;
        return {
          outcome: "failed",
          exitCode: null,
          timedOut: false,
          output,
          outputPreview: buildOutputPreview(output),
          nextStateJson: input.previousStateJson,
          stateUpdated: false,
        } satisfies GateScriptResult;
      }

      if (Option.isNone(timed.success)) {
        const output = `Gate script timed out after ${timeoutSeconds}s.`;
        return {
          outcome: "failed",
          exitCode: null,
          timedOut: true,
          output,
          outputPreview: buildOutputPreview(output),
          nextStateJson: input.previousStateJson,
          stateUpdated: false,
        } satisfies GateScriptResult;
      }

      const { stdout, stderr, exitCode } = timed.success.value;
      let nextStateJson = input.previousStateJson;
      let stateUpdated = false;
      const rawState = yield* fileSystem
        .readFileString(stateFilePath)
        .pipe(Effect.orElseSucceed(() => null));
      const normalizedState = rawState === null ? null : normalizeGateStateJson(rawState);
      if (normalizedState !== null) {
        stateUpdated = normalizedState !== input.previousStateJson;
        nextStateJson = normalizedState;
      }

      const combined = [stdout.trim(), stderr.trim()].filter(Boolean).join("\n");
      if (exitCode === 0 && combined.length === 0) {
        return {
          outcome: "skipped",
          exitCode: 0,
          timedOut: false,
          output: "",
          outputPreview: null,
          nextStateJson,
          stateUpdated,
        } satisfies GateScriptResult;
      }

      const output = combined.length > 0 ? combined : `Gate script exited with code ${exitCode}.`;
      return {
        outcome: exitCode === 0 ? "triggered" : "failed",
        exitCode,
        timedOut: false,
        output,
        outputPreview: buildOutputPreview(output),
        nextStateJson,
        stateUpdated,
      } satisfies GateScriptResult;
    }),
  ).pipe(
    Effect.catch((error) => {
      const message = error instanceof Error ? error.message : String(error);
      const output = `Gate script setup failed: ${message}`;
      return Effect.succeed({
        outcome: "failed",
        exitCode: null,
        timedOut: false,
        output,
        outputPreview: buildOutputPreview(output),
        nextStateJson: input.previousStateJson,
        stateUpdated: false,
      } satisfies GateScriptResult);
    }),
  );

  return yield* program;
});
