import type { AgentRoleState, ChannelInboxItem, DispatchLogItem, EphemeralReceipt, OccupancyItem } from '@/types';
import { ActivityView } from '@/components/ActivityView';
import {
  Sheet,
  SheetBody,
  SheetContent,
  SheetDescription,
  SheetHeader,
  SheetTitle,
} from '@/components/ui/sheet';

interface ActivitySheetProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  repo?: string;
  channelInboxItems?: ChannelInboxItem[];
  occupancies: OccupancyItem[];
  agentStates?: AgentRoleState[];
  dispatchLogs: DispatchLogItem[];
  ephemeralReceipts?: EphemeralReceipt[];
  readonly?: boolean;
  onReleaseSlot: (args: { repo?: string; number?: number; memberId?: string; slot?: string }) => void;
  onRetryChannelInbox?: (args: {
    id?: number;
    subscriptionId?: string;
    subscriptionIds?: string[];
    repo?: string;
  }) => void;
  onDismissChannelInbox?: (id: number) => void;
  onBindSubscription?: (subscriptionId: string) => void;
}

export function ActivitySheet({
  open,
  onOpenChange,
  repo = '',
  channelInboxItems = [],
  occupancies,
  agentStates,
  dispatchLogs,
  ephemeralReceipts,
  readonly = false,
  onReleaseSlot,
  onRetryChannelInbox,
  onDismissChannelInbox,
  onBindSubscription,
}: ActivitySheetProps) {
  return (
    <Sheet open={open} onOpenChange={onOpenChange}>
      <SheetContent>
        <SheetHeader>
          <SheetTitle>活动与运行</SheetTitle>
          <SheetDescription>
            {repo
              ? `${repo} 的未送达渠道告警、活跃槽位占用与近期派发记录。`
              : '未送达的渠道告警、活跃槽位占用与近期派发记录。'}
          </SheetDescription>
        </SheetHeader>

        <SheetBody>
          <ActivityView
            repo={repo}
            channelInboxItems={channelInboxItems}
            occupancies={occupancies}
            agentStates={agentStates}
            dispatchLogs={dispatchLogs}
            ephemeralReceipts={ephemeralReceipts}
            readonly={readonly}
            onReleaseSlot={onReleaseSlot}
            onRetryChannelInbox={onRetryChannelInbox}
            onDismissChannelInbox={onDismissChannelInbox}
            onBindSubscription={onBindSubscription}
          />
        </SheetBody>
      </SheetContent>
    </Sheet>
  );
}
