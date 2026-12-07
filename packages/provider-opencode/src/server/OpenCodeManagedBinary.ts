import * as Context from "effect/Context";
import type * as Effect from "effect/Effect";

export class OpenCodeManagedBinary extends Context.Service<
  OpenCodeManagedBinary,
  {
    readonly canInstall: boolean;
    readonly resolveBinaryPath: Effect.Effect<string | null>;
  }
>()("@t3tools/provider-opencode/server/OpenCodeManagedBinary") {}
