import type { ComposerCard } from "@t3tools/client-runtime/composer-dismissals";
import { msg } from "gt-i18n";
import { View } from "nitro-ui-renderer";
import { useSyncExternalStore, type ReactNode } from "react";

import { useMessages } from "../../i18n/messages.ts";
import { composerDismissals } from "../../state/composerDismissals.ts";
import { Icon } from "../../ui/Icon.tsx";
import { Pressable } from "../../ui/Pressable.tsx";
import { useTheme } from "../../ui/theme.ts";

export function ComposerNotice({
  card,
  children,
  busy,
}: {
  readonly card: ComposerCard;
  readonly children: ReactNode;
  readonly busy?: boolean;
}) {
  const theme = useTheme();
  const m = useMessages();
  const saved = useSyncExternalStore(composerDismissals.subscribe, composerDismissals.getSnapshot);
  const hidden = saved.get(card.key) === card.version;
  return (
    <View layout={{ flexDirection: "row", alignItems: "flex-start", justifyContent: "flex-end" }}>
      {hidden ? null : <View layout={{ flex: 1 }}>{children}</View>}
      <Pressable
        accessibilityTitle={hidden ? m(msg("Show")) : m(msg("Hide"))}
        disabled={busy === true}
        onPress={() => composerDismissals.set([card], !hidden)}
        layout={{ padding: 10 }}
      >
        <Icon name={hidden ? "eye" : "xmark"} size={15} color={theme.muted} />
      </Pressable>
    </View>
  );
}
