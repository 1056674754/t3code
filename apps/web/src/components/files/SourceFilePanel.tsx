import { msg, useMessages } from "gt-react";
import {
  SOURCE_CONTROL_MEDIA_ASSET,
  type AssetResource,
  type EnvironmentId,
  type ScopedThreadRef,
} from "@t3tools/contracts";

import { useAssetUrlRefresh, useAssetUrlState } from "~/assets/assetUrls";
import { Spinner } from "~/components/ui/spinner";
import type { SourceFileSurface } from "~/rightPanelStore";

import { BrowserDocumentFrame, isPdfPreviewFile } from "./BrowserDocumentFrame";
import { FileSurfaceFailure } from "./fileSurfaceChrome";

/**
 * A document a change request body points at on its host. The bytes come through the server's
 * signed source-control media route, which holds the host credential, so a private upload still
 * renders here. PDFs use the app's own viewer rather than a browser tab or an external app.
 */
export function SourceFilePanel(props: {
  readonly environmentId: EnvironmentId;
  readonly threadRef: ScopedThreadRef;
  readonly surface: SourceFileSurface;
}) {
  const messages = useMessages();
  const resource: AssetResource = {
    _tag: SOURCE_CONTROL_MEDIA_ASSET,
    cwd: props.surface.cwd,
    url: props.surface.url,
    ...(props.surface.repository === undefined ? {} : { repository: props.surface.repository }),
  };
  const assetUrl = useAssetUrlState(props.environmentId, resource);
  const refreshAssetUrl = useAssetUrlRefresh(props.environmentId, resource);
  if (assetUrl._tag === "Failure") {
    return (
      <FileSurfaceFailure
        message={messages(msg("This file is unavailable."))}
        onRetry={() => void refreshAssetUrl().catch(() => undefined)}
      />
    );
  }
  if (assetUrl._tag !== "Success") {
    return (
      <div className="flex min-h-0 flex-1 items-center justify-center text-muted-foreground">
        <Spinner size="lg" />
      </div>
    );
  }
  return (
    <BrowserDocumentFrame
      src={assetUrl.url}
      title={props.surface.fileName}
      pdf={isPdfPreviewFile(props.surface.fileName)}
      isLocalFile={false}
      threadRef={props.threadRef}
      documentId={`${props.environmentId}:source-file:${props.surface.url}`}
    />
  );
}
