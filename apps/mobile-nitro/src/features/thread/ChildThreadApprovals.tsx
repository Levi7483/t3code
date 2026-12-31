import { visibleApprovals, workerCard } from "@t3tools/client-runtime/composer-dismissals";
import { useSyncExternalStore } from "react";
import { composerDismissals } from "../../state/composerDismissals.ts";
import { respondingRequestsAtom } from "../../state/threadRequests.ts";
import { Icon } from "../../ui/Icon.tsx";
import { Pressable } from "../../ui/Pressable.tsx";
import { useAtomValue } from "@effect/atom-react";
import type { ChildThreadApproval } from "@t3tools/client-runtime/state/thread-requests";
import { AuthOrchestrationOperateScope } from "@t3tools/contracts/auth";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import { msg } from "gt-i18n";
import { ScrollView, ScrollViewContent, Text, View } from "nitro-ui-renderer";

import { useMessages } from "../../i18n/messages.ts";
import { useEnvironmentScope } from "../../state/server.ts";
import { childThreadApprovalsAtom } from "../../state/threads.ts";
import { useTheme } from "../../ui/theme.ts";
import { PendingApprovalCard } from "./RequestCards.tsx";

function ChildApproval(props: {
  readonly entry: ChildThreadApproval;
  readonly onDismiss: () => void;
}) {
  const theme = useTheme();
  const m = useMessages();
  const { entry } = props;
  const responding = useAtomValue(respondingRequestsAtom)[entry.approval.requestId] === true;
  const canOperate = useEnvironmentScope(entry.thread.environmentId, AuthOrchestrationOperateScope);
  return (
    <View layout={{ gap: 6 }}>
      <View layout={{ flexDirection: "row", alignItems: "center", gap: 6 }}>
        <Text
          fontSize={13}
          fontWeight="bold"
          color={theme.foreground}
          layout={{ paddingLeft: 4, flex: 1 }}
        >
          {m(msg`Approval from ${{ title: entry.title }}`)}
        </Text>
        <Pressable
          accessibilityTitle={m(msg("Dismiss"))}
          disabled={responding}
          onPress={props.onDismiss}
          layout={{ padding: 8 }}
        >
          <Icon name="xmark" size={14} color={theme.muted} />
        </Pressable>
      </View>
      <PendingApprovalCard
        threadRef={entry.thread}
        approval={entry.approval}
        canOperate={canOperate}
      />
    </View>
  );
}

/**
 * apps/mobile's ChildThreadApprovals: bubbles pending approval requests from child/subagent
 * threads into the parent thread above its composer.
 */
export function ChildThreadApprovals(props: { readonly threadRef: ScopedThreadRef }) {
  const saved = useSyncExternalStore(composerDismissals.subscribe, composerDismissals.getSnapshot);
  const approvals = visibleApprovals(
    useAtomValue(childThreadApprovalsAtom(props.threadRef)),
    props.threadRef,
    saved,
  );
  if (approvals.length === 0) return null;
  const cards = approvals.map((entry) => (
    <ChildApproval
      key={workerCard(props.threadRef, entry).key}
      entry={entry}
      onDismiss={() => composerDismissals.set([workerCard(props.threadRef, entry)], true)}
    />
  ));
  if (cards.length === 1) return cards[0]!;
  return (
    <ScrollView
      contentInsetAdjustmentBehavior="never"
      isNestedScrollingEnabled
      layout={{ maxHeight: 280 }}
    >
      <ScrollViewContent layout={{ gap: 10 }}>{cards}</ScrollViewContent>
    </ScrollView>
  );
}
