import { View } from "react-native";

import { cn } from "../../lib/cn";

import type { RowActionSlotProps } from "./RowActionSlot.types";

/** A 44pt trailing slot, the compact IconButton's touch target, kept even when the action is absent. */
export function RowActionSlot(props: RowActionSlotProps) {
  if (props.available === false) return <View className="w-[44px] shrink-0" />;
  return (
    <View
      className={cn(
        "size-[44px] shrink-0 items-center justify-center",
        props.titleLine && "self-start",
      )}
    >
      {props.children}
    </View>
  );
}
