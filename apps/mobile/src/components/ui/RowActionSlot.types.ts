import type { ReactNode } from "react";

export interface RowActionSlotProps {
  readonly children?: ReactNode;
  readonly titleLine?: boolean;
  readonly available?: boolean;
  /** The slot sits at a card's trailing edge. Android insets it; iOS does not. */
  readonly cardEdge?: boolean;
}
