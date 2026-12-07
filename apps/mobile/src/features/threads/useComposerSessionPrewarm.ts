import { useAtomValue } from "@effect/atom-react";
import type { EnvironmentId, RunId, ThreadId } from "@t3tools/contracts";
import { useEffect, useRef } from "react";

import { orchestrationEnvironment } from "../../state/orchestration";
import { useAtomCommand } from "../../state/use-atom-command";

const COMPOSER_PREWARM_DELAY_MS = 1_500;
// Matches ProviderSessionManager's 2-minute idle timeout so a later idle period can pre-warm again.
const COMPOSER_PREWARM_COOLDOWN_MS = 2 * 60 * 1_000;

export function useComposerSessionPrewarm(input: {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId | null;
  readonly latestRunId: RunId | null;
  readonly eligible: boolean;
}): {
  readonly onTypingChange: (text: string) => void;
  readonly cancel: () => void;
} {
  const { environmentId, threadId, latestRunId, eligible } = input;
  const permitted = useAtomValue(
    orchestrationEnvironment.prewarmThread.permissionAtom(environmentId),
  );
  const prewarmThread = useAtomCommand(orchestrationEnvironment.prewarmThread);
  const enabled = eligible && permitted && threadId !== null && latestRunId !== null;
  const idlePeriodKey =
    threadId !== null && latestRunId !== null
      ? `${environmentId}\u0000${threadId}\u0000${latestRunId}`
      : null;

  const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const lastWarmedRef = useRef<{ readonly key: string; readonly at: number } | null>(null);

  const cancel = () => {
    if (timerRef.current === null) return;
    clearTimeout(timerRef.current);
    timerRef.current = null;
  };

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- cancels the pending pre-warm timer when the thread changes, becomes busy, or unmounts
  useEffect(() => {
    if (!enabled || idlePeriodKey === null) {
      if (timerRef.current !== null) {
        clearTimeout(timerRef.current);
        timerRef.current = null;
      }
    }
    return () => {
      if (timerRef.current !== null) {
        clearTimeout(timerRef.current);
        timerRef.current = null;
      }
    };
  }, [enabled, idlePeriodKey]);

  const onTypingChange = (text: string) => {
    if (!enabled || idlePeriodKey === null || threadId === null || text.trim().length === 0) {
      cancel();
      return;
    }
    const lastWarmed = lastWarmedRef.current;
    if (
      lastWarmed !== null &&
      lastWarmed.key === idlePeriodKey &&
      Date.now() - lastWarmed.at < COMPOSER_PREWARM_COOLDOWN_MS
    ) {
      return;
    }
    if (timerRef.current !== null) return;
    timerRef.current = setTimeout(() => {
      timerRef.current = null;
      lastWarmedRef.current = { key: idlePeriodKey, at: Date.now() };
      void prewarmThread({ environmentId, input: { threadId } }).catch(() => undefined);
    }, COMPOSER_PREWARM_DELAY_MS);
  };

  return { onTypingChange, cancel };
}
