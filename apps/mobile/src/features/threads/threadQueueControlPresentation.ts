import type { EnvironmentId, RunId, ThreadId } from "@t3tools/contracts";
import { msg } from "gt-react-native";
import { assistantCitationsToPlainText } from "@t3tools/shared/assistantCitations";
import {
  isAttachmentOnlyBootstrapPrompt,
  replaceComposerContextReferences,
} from "@t3tools/shared/composerContextReferences";
import { composerFileLinksToPlainText } from "@t3tools/shared/composerInlineTokens";

export const REMOVE_QUEUED_MESSAGE_ACCESSIBILITY_LABEL = msg("Remove queued message");

export interface ThreadQueueRowControls {
  readonly canDismiss: boolean;
  readonly canEdit: boolean;
  readonly canSend: boolean;
  readonly dismissAccessibilityLabel: string;
  readonly displayText: string;
  readonly isEditing: boolean;
}

export function resolveThreadQueueRowControls(input: {
  readonly busy: boolean;
  readonly canPromoteToSteer: boolean;
  readonly canSendNow: boolean;
  /** Something else holds the composer, such as an open question. */
  readonly editBlocked?: boolean;
  readonly isEditing?: boolean;
  /** A guest's message keeps the guest's words; the owner can cancel it, not rewrite it. */
  readonly isGuestMessage?: boolean;
  readonly text: string;
}): ThreadQueueRowControls {
  const mutationEnabled = !input.busy;
  const isEditing = input.isEditing === true;

  return {
    canDismiss: !input.busy,
    // Re-opening the row already in the composer would reload it and throw
    // away whatever has been typed since.
    canEdit:
      mutationEnabled && !isEditing && input.isGuestMessage !== true && input.editBlocked !== true,
    canSend: mutationEnabled && (input.canPromoteToSteer || input.canSendNow) && !isEditing,
    dismissAccessibilityLabel: REMOVE_QUEUED_MESSAGE_ACCESSIBILITY_LABEL,
    // Editing and sending keep the original text so quoted citations stay linked.
    displayText: isAttachmentOnlyBootstrapPrompt(input.text)
      ? ""
      : assistantCitationsToPlainText(
          composerFileLinksToPlainText(
            replaceComposerContextReferences(input.text, (reference) => reference.label),
          ),
        ).trim(),
    isEditing,
  };
}

export function buildCancelQueuedRunCommand(input: {
  readonly environmentId: EnvironmentId;
  readonly runId: RunId;
  readonly threadId: ThreadId;
}): {
  readonly environmentId: EnvironmentId;
  readonly input: {
    readonly runId: RunId;
    readonly threadId: ThreadId;
  };
} {
  return {
    environmentId: input.environmentId,
    input: {
      runId: input.runId,
      threadId: input.threadId,
    },
  };
}

export function resolveQueuedRunReorderTarget(
  reorderableRunIds: ReadonlyArray<RunId>,
  runId: RunId,
  direction: "up" | "down",
): RunId | null | undefined {
  const index = reorderableRunIds.indexOf(runId);
  if (index === -1) return undefined;
  if (direction === "up") {
    return index > 0 ? reorderableRunIds[index - 1]! : undefined;
  }
  return index < reorderableRunIds.length - 1 ? (reorderableRunIds[index + 2] ?? null) : undefined;
}

export function buildReorderQueuedRunCommand(input: {
  readonly environmentId: EnvironmentId;
  readonly runId: RunId;
  readonly beforeRunId: RunId | null;
  readonly threadId: ThreadId;
}): {
  readonly environmentId: EnvironmentId;
  readonly input: {
    readonly runId: RunId;
    readonly beforeRunId: RunId | null;
    readonly threadId: ThreadId;
  };
} {
  return {
    environmentId: input.environmentId,
    input: {
      runId: input.runId,
      beforeRunId: input.beforeRunId,
      threadId: input.threadId,
    },
  };
}
