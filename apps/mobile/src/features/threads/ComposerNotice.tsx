import type { ComposerCard } from "@t3tools/client-runtime/composer-dismissals";
import { useGT } from "gt-react-native";
import { useSyncExternalStore, type ReactNode } from "react";
import { Pressable, View } from "react-native";

import { SymbolView } from "../../components/ui/AppSymbol";
import { composerDismissals } from "../../state/composerDismissals";

export function ComposerNotice({
  card,
  children,
  busy,
}: {
  readonly card: ComposerCard;
  readonly children: ReactNode;
  readonly busy?: boolean;
}) {
  const gt = useGT();
  const saved = useSyncExternalStore(composerDismissals.subscribe, composerDismissals.getSnapshot);
  const hidden = saved.get(card.key) === card.version;
  return (
    <View className="flex-row items-start justify-end pe-2">
      {hidden ? null : <View className="min-w-0 flex-1">{children}</View>}
      <Pressable
        accessibilityRole="button"
        accessibilityLabel={hidden ? gt`Show` : gt`Hide`}
        disabled={busy}
        onPress={() => composerDismissals.set([card], !hidden)}
        className="p-2.5 active:opacity-60"
      >
        <SymbolView
          name={hidden ? "eye" : "xmark"}
          size={15}
          tintColorClassName="accent-icon-muted"
          type="monochrome"
        />
      </Pressable>
    </View>
  );
}
