import { useAtomValue } from "@effect/atom-react";
import { scopedThreadKey, scopeThreadRef } from "@t3tools/client-runtime/environment";
import type { ScopedThreadRef } from "@t3tools/contracts";
import { Outlet, createFileRoute, redirect } from "@tanstack/react-router";
import * as Option from "effect/Option";
import { AsyncResult } from "effect/reactivity";
import { Activity, useState } from "react";

import { ThreadRouteView } from "../components/ThreadRouteView";
import { WarmThreadCacheKeysContext } from "../components/chat/backgroundThread";
import { GlobalVoiceInputIndicator } from "../components/chat/GlobalVoiceInputIndicator";
import { retainThreadFindForRoute } from "../components/chat/threadFindStore";
import {
  EMPTY_WARM_THREAD_CACHE,
  reconcileWarmThreadCache,
  warmThreadTargetKey,
  type WarmThreadCacheEntry,
  type WarmThreadCacheState,
} from "../components/chat/warmThreadCache";
import { ThreadLinkPrompt } from "../components/promptLinks/ThreadLinkPrompt";
import { isAppModalPage } from "../components/sidebar/mainAppLocation";
import { SidebarInset } from "../components/ui/sidebar";
import { useComposerDraftStore } from "../composerDraftStore";
import { useShownThreadRouteTarget } from "../hooks/useShownThreadRouteTarget";
import { appAtomRegistry } from "../rpc/atomRegistry";
import { useThreadRefs } from "../state/entities";
import { environmentUnreachableAtom } from "../state/presentation";
import { environmentShell } from "../state/shell";
import { environmentThreadShells, environmentThreadStateAtom } from "../state/threads";
import {
  isThreadRouteSnapshotAuthoritative,
  resolveThreadRouteTarget,
  type ThreadRouteTarget,
} from "../threadRoutes";

function isCachedServerThreadInvalid(ref: ScopedThreadRef, seenInLiveShell: boolean): boolean {
  const shell = appAtomRegistry.get(environmentThreadShells.quietThreadShellAtom(ref));
  if (shell !== null && (shell.deletedAt != null || shell.archivedAt != null)) {
    return true;
  }
  if (appAtomRegistry.get(environmentUnreachableAtom(ref.environmentId))) {
    return true;
  }
  const detailResult = appAtomRegistry.get(
    environmentThreadStateAtom(ref.environmentId, ref.threadId),
  );
  if (AsyncResult.isSuccess(detailResult)) {
    if (detailResult.value.status === "deleted") return true;
    const projection = Option.getOrNull(detailResult.value.data);
    if (
      projection !== null &&
      (projection.thread.deletedAt !== null || projection.thread.archivedAt !== null)
    ) {
      return true;
    }
  }
  if (!seenInLiveShell || shell !== null) {
    return false;
  }
  const shellStatus = appAtomRegistry.get(environmentShell.statusAtom(ref.environmentId));
  if (!isThreadRouteSnapshotAuthoritative(shellStatus)) {
    return false;
  }
  return useComposerDraftStore.getState().getDraftThreadByRef(ref) === null;
}

function useWarmThreadCache(shownTarget: ThreadRouteTarget | null): {
  readonly entries: ReadonlyArray<WarmThreadCacheEntry>;
  readonly warmThreadKeys: ReadonlySet<string>;
} {
  const liveThreadRefs = useThreadRefs();
  const hiddenThreadKeys = useAtomValue(environmentThreadShells.hiddenThreadKeysAtom);
  const draftThreadsByThreadKey = useComposerDraftStore((store) => store.draftThreadsByThreadKey);
  const promotedDraftRedirects = useComposerDraftStore((store) => store.promotedDraftRedirects);
  const [cacheState, setCacheState] = useState<WarmThreadCacheState>(EMPTY_WARM_THREAD_CACHE);

  const liveServerThreadKeys = new Set(liveThreadRefs.map(scopedThreadKey));
  const nextCacheState = reconcileWarmThreadCache(cacheState, {
    activeTarget: shownTarget,
    liveServerThreadKeys,
    hiddenThreadKeys,
    draftExists: (draftId) => draftThreadsByThreadKey[draftId] !== undefined,
    promotedDraftRedirect: (draftId) => promotedDraftRedirects[draftId] ?? null,
    draftIdForServerRef: (ref) => useComposerDraftStore.getState().getDraftIdByRef(ref),
    isServerThreadInvalid: isCachedServerThreadInvalid,
  });
  if (nextCacheState !== cacheState) {
    setCacheState(nextCacheState);
  }
  const warmThreadKeys = new Set<string>();
  for (const entry of nextCacheState.entries) {
    if (entry.target.kind === "server") {
      warmThreadKeys.add(scopedThreadKey(entry.target.threadRef));
    } else {
      const draft = draftThreadsByThreadKey[entry.target.draftId];
      const ref = draft
        ? scopeThreadRef(draft.environmentId, draft.threadId)
        : promotedDraftRedirects[entry.target.draftId];
      if (ref) {
        warmThreadKeys.add(scopedThreadKey(ref));
      }
    }
  }
  return { entries: nextCacheState.entries, warmThreadKeys };
}

function ChatRouteLayout() {
  // Keep recent threads warm inside Activity boundaries so switching avoids DOM teardown and draft promotion keeps ChatView mounted.
  const { shownTarget, modalOpen } = useShownThreadRouteTarget();
  const { entries: warmThreads, warmThreadKeys } = useWarmThreadCache(shownTarget);
  const activeTargetKey = shownTarget ? warmThreadTargetKey(shownTarget) : null;

  return (
    <>
      {shownTarget?.kind === "server" && !modalOpen ? (
        <ThreadLinkPrompt threadRef={shownTarget.threadRef} />
      ) : null}
      <WarmThreadCacheKeysContext value={warmThreadKeys}>
        {warmThreads.map((entry) => {
          const isActive = entry.targetKey === activeTargetKey;
          return (
            <Activity key={entry.instanceKey} mode={isActive ? "visible" : "hidden"}>
              <ThreadRouteView
                target={entry.target}
                background={modalOpen || !isActive}
                isActive={isActive}
                promotedDraftId={entry.promotedDraftId ?? null}
              />
            </Activity>
          );
        })}
      </WarmThreadCacheKeysContext>
      {shownTarget ? null : modalOpen ? <SidebarInset className="h-dvh" /> : <Outlet />}
      {modalOpen ? <Outlet /> : null}
      <GlobalVoiceInputIndicator hidden={modalOpen} />
    </>
  );
}

export const Route = createFileRoute("/_chat")({
  beforeLoad: async ({ context, location }) => {
    if (
      context.authGateState.status !== "authenticated" &&
      context.authGateState.status !== "hosted-static"
    ) {
      throw redirect({ to: "/pair", replace: true });
    }
    return { appModalPage: isAppModalPage(location.pathname) };
  },
  component: ChatRouteLayout,
  // Every match carries the whole location's params, so this layout sees the thread route's too.
  onEnter: ({ context, params }) => retainThreadFindForRouteMatch(context.appModalPage, params),
  onStay: ({ context, params }) => retainThreadFindForRouteMatch(context.appModalPage, params),
  onLeave: () => retainThreadFindForRoute({ modalPage: false, threadRef: null }),
});

function retainThreadFindForRouteMatch(
  modalPage: boolean,
  params: Partial<Record<"environmentId" | "threadId", string>>,
) {
  const target = resolveThreadRouteTarget(params);
  retainThreadFindForRoute({
    modalPage,
    threadRef: target?.kind === "server" ? target.threadRef : null,
  });
}
