import type { ChannelInboxItem, DispatchLogItem, OccupancyItem } from '@/types';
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
  channelInboxItems?: ChannelInboxItem[];
  occupancies: OccupancyItem[];
  dispatchLogs: DispatchLogItem[];
  onReleaseSlot: (args: { repo?: string; number?: number; memberId?: string; slot?: string }) => void;
  onRetryChannelInbox?: (args: { id?: number; subscriptionId?: string }) => void;
  onDismissChannelInbox?: (id: number) => void;
}

export function ActivitySheet({
  open,
  onOpenChange,
  channelInboxItems = [],
  occupancies,
  dispatchLogs,
  onReleaseSlot,
  onRetryChannelInbox,
  onDismissChannelInbox,
}: ActivitySheetProps) {
  return (
    <Sheet open={open} onOpenChange={onOpenChange}>
      <SheetContent>
        <SheetHeader>
          <SheetTitle>活动与运行</SheetTitle>
          <SheetDescription>未送达的渠道告警、活跃槽位占用与近期派发记录。</SheetDescription>
        </SheetHeader>

        <SheetBody>
          <ActivityView
            channelInboxItems={channelInboxItems}
            occupancies={occupancies}
            dispatchLogs={dispatchLogs}
            onReleaseSlot={onReleaseSlot}
            onRetryChannelInbox={onRetryChannelInbox}
            onDismissChannelInbox={onDismissChannelInbox}
          />
        </SheetBody>
      </SheetContent>
    </Sheet>
  );
}
