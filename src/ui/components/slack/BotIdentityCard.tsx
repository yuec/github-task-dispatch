import * as React from 'react';
import { Check, Copy } from 'lucide-react';
import { copyTextToClipboard } from '@/lib/utils';
import { RoleAvatar } from '@/components/RoleAvatar';
import { Button } from '@/components/ui/button';
import { useOptionalToast } from '@/components/ui/toaster';

export interface BotIdentityCardProps {
  botName: string;
  workspaceName: string;
  avatarUrl?: string;
  channelDisplay?: string;
  botId?: string;
  appId?: string;
  badge?: React.ReactNode;
}

export function BotIdentityCard({
  botName,
  workspaceName,
  avatarUrl = '',
  channelDisplay = '',
  botId = '',
  appId = '',
  badge = null,
}: BotIdentityCardProps) {
  const toastCtx = useOptionalToast();
  const [copiedBotId, setCopiedBotId] = React.useState(false);
  const [copyError, setCopyError] = React.useState('');
  const copyTimerRef = React.useRef<ReturnType<typeof setTimeout> | null>(null);

  React.useEffect(() => {
    setCopyError('');
    setCopiedBotId(false);
  }, [botId]);

  React.useEffect(() => {
    return () => {
      if (copyTimerRef.current) {
        clearTimeout(copyTimerRef.current);
        copyTimerRef.current = null;
      }
    };
  }, []);

  const handleCopyBotId = async () => {
    if (!botId) return;
    setCopyError('');
    try {
      await copyTextToClipboard(botId);
      setCopiedBotId(true);
      if (copyTimerRef.current) clearTimeout(copyTimerRef.current);
      copyTimerRef.current = setTimeout(() => {
        setCopiedBotId(false);
        copyTimerRef.current = null;
      }, 1600);
    } catch (err: unknown) {
      setCopiedBotId(false);
      if (copyTimerRef.current) {
        clearTimeout(copyTimerRef.current);
        copyTimerRef.current = null;
      }
      const rawMsg = err instanceof Error && err.message ? err.message.trim() : '';
      const description =
        rawMsg && rawMsg !== '复制失败'
          ? rawMsg
          : '自动复制失败，请手动选中上方 Bot ID 复制';
      setCopyError(description);
      toastCtx?.toast({
        variant: 'destructive',
        title: '复制 Bot ID 失败',
        description,
      });
    }
  };

  return (
    <div className="flex items-center gap-2.5 rounded-lg border border-border bg-muted/25 px-3 py-2.5 text-xs">
      <RoleAvatar role="control" size="md" imageUrl={avatarUrl} label={botName} />
      <div className="min-w-0 flex-1 space-y-0.5">
        <div className="flex items-center justify-between gap-2">
          <div className="min-w-0 truncate font-medium text-foreground">
            @{botName}（{workspaceName}）{channelDisplay ? ` → ${channelDisplay}` : ''}
          </div>
          {badge}
        </div>
        {(botId || appId) && (
          <div className="flex items-center gap-1.5 font-mono text-[11px] text-muted-foreground">
            <span className="truncate">
              {botId ? `Bot ID: ${botId}` : ''}
              {appId ? `${botId ? ' | ' : ''}App ID: ${appId}` : ''}
            </span>
            {botId && (
              <Button
                type="button"
                variant="ghost"
                size="icon-xs"
                onClick={() => void handleCopyBotId()}
                aria-label="复制 Bot ID"
                title="复制 Bot ID"
                className="text-muted-foreground hover:text-foreground"
              >
                {copiedBotId ? (
                  <Check className="h-3 w-3 text-emerald-600" />
                ) : (
                  <Copy className="h-3 w-3" />
                )}
              </Button>
            )}
          </div>
        )}
        {copyError && (
          <p role="alert" className="text-[11px] text-destructive [overflow-wrap:anywhere]">
            {copyError}
          </p>
        )}
      </div>
    </div>
  );
}
