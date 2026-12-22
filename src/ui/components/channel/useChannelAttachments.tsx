import * as React from 'react';
import { Check, Copy } from 'lucide-react';
import type {
  ChannelAttachmentItem,
  ChannelAttachmentPreview,
  ChannelMessageItem,
} from '@/types';
import { copyTextToClipboard } from '@/lib/utils';
import { formatFileSize } from '@/components/channel/formatters';
import { Button } from '@/components/ui/button';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog';

const AUTO_IMAGE_PREVIEW_MAX_BYTES = 4 * 1024 * 1024;
const MAX_CONCURRENT_ATTACHMENT_LOADS = 2;

export function useChannelAttachments({
  defaultSubscriptionId = '',
  callUiTool,
  toast,
}: {
  defaultSubscriptionId?: string;
  callUiTool: (name: string, args?: Record<string, any>) => Promise<any>;
  toast: (opts: any) => void;
}) {
  const [previews, setPreviews] = React.useState<Record<string, ChannelAttachmentPreview>>({});
  const previewsRef = React.useRef<Record<string, ChannelAttachmentPreview>>({});
  previewsRef.current = previews;

  const [lightbox, setLightbox] = React.useState<{
    att: ChannelAttachmentItem;
    message: ChannelMessageItem;
  } | null>(null);
  const [copiedLightboxPath, setCopiedLightboxPath] = React.useState(false);

  const loadQueueRef = React.useRef<
    Array<{
      subscriptionId: string;
      att: ChannelAttachmentItem;
      msg: ChannelMessageItem;
      refresh: boolean;
    }>
  >([]);
  const inFlightIdsRef = React.useRef<Set<string>>(new Set());
  const inFlightCountRef = React.useRef<number>(0);

  const drainAttachmentQueue = React.useCallback(() => {
    while (
      inFlightCountRef.current < MAX_CONCURRENT_ATTACHMENT_LOADS &&
      loadQueueRef.current.length > 0
    ) {
      const nextJob = loadQueueRef.current.shift()!;
      const fileId = nextJob.att.id;
      const previewKey = `${nextJob.subscriptionId}::${fileId}`;
      if (inFlightIdsRef.current.has(previewKey)) continue;
      inFlightIdsRef.current.add(previewKey);
      inFlightCountRef.current += 1;

      setPreviews((prev) => {
        const next = {
          ...prev,
          [previewKey]: {
            ...(prev[previewKey] || { fileId }),
            fileId,
            loading: true,
            missingScope: undefined,
            error: undefined,
          },
        };
        previewsRef.current = next;
        return next;
      });

      void callUiTool('ui_channel_read_attachment', {
        subscriptionId: nextJob.subscriptionId,
        fileId,
        channelId: nextJob.msg.channel_id,
        messageId: nextJob.msg.message_id,
        refresh: nextJob.refresh,
      })
        .then((res) => {
          setPreviews((prev) => {
            const nextEntry: ChannelAttachmentPreview = res?.missingScope
              ? {
                  fileId,
                  loading: false,
                  loaded: true,
                  missingScope: true,
                  error: res.error || '缺少 files:read 权限',
                }
              : {
                  fileId,
                  loading: false,
                  loaded: true,
                  name: res?.name || nextJob.att.name,
                  mimeType: res?.mimeType || nextJob.att.mimeType,
                  size: Number(res?.size ?? nextJob.att.size ?? 0),
                  isImage: Boolean(res?.isImage ?? nextJob.att.isImage),
                  localPath: res?.localPath || '',
                  inlineImage: Boolean(res?.inlineImage),
                  dataUrl: res?.dataUrl || '',
                  tooLarge: Boolean(nextJob.att.isImage && !res?.inlineImage),
                };
            const next = { ...prev, [previewKey]: nextEntry };
            previewsRef.current = next;
            return next;
          });
        })
        .catch((err: any) => {
          setPreviews((prev) => {
            const next = {
              ...prev,
              [previewKey]: {
                fileId,
                loading: false,
                loaded: true,
                error: err?.message || '下载附件失败',
              },
            };
            previewsRef.current = next;
            return next;
          });
        })
        .finally(() => {
          inFlightIdsRef.current.delete(previewKey);
          inFlightCountRef.current = Math.max(0, inFlightCountRef.current - 1);
          drainAttachmentQueue();
        });
    }
  }, [callUiTool]);

  const handleLoadAttachment = React.useCallback(
    (att: ChannelAttachmentItem, msg: ChannelMessageItem, refresh = false) => {
      const targetSubId = msg.subscription_id || defaultSubscriptionId;
      if (!targetSubId || !att?.id) return;
      const previewKey = `${targetSubId}::${att.id}`;
      if (!refresh && inFlightIdsRef.current.has(previewKey)) return;
      if (refresh) {
        loadQueueRef.current = loadQueueRef.current.filter(
          (j) => `${j.subscriptionId}::${j.att.id}` !== previewKey
        );
      }
      if (!loadQueueRef.current.some((j) => `${j.subscriptionId}::${j.att.id}` === previewKey)) {
        loadQueueRef.current.push({
          subscriptionId: targetSubId,
          att,
          msg,
          refresh,
        });
      }
      drainAttachmentQueue();
    },
    [defaultSubscriptionId, drainAttachmentQueue]
  );

  const ensurePreviews = React.useCallback(
    (list: ChannelMessageItem[]) => {
      for (const msg of list) {
        const targetSubId = msg.subscription_id || defaultSubscriptionId;
        if (!targetSubId) continue;
        for (const att of msg.attachments || []) {
          if (!att.isImage || att.size > AUTO_IMAGE_PREVIEW_MAX_BYTES) continue;
          const existing = previewsRef.current[`${targetSubId}::${att.id}`];
          if (existing?.loading || existing?.loaded || existing?.missingScope) continue;
          handleLoadAttachment(att, msg, false);
        }
      }
    },
    [defaultSubscriptionId, handleLoadAttachment]
  );

  const clearMissingScopePreviewsForSub = React.useCallback((subId: string) => {
    if (!subId) return false;
    const prefix = `${subId}::`;
    let clearedAny = false;
    const prev = previewsRef.current;
    const next: Record<string, ChannelAttachmentPreview> = {};
    for (const [k, v] of Object.entries(prev)) {
      if (k.startsWith(prefix) && v?.missingScope) {
        clearedAny = true;
        continue;
      }
      next[k] = v;
    }
    if (clearedAny) {
      previewsRef.current = next;
      setPreviews(next);
    }
    return clearedAny;
  }, []);

  const lightboxPreview = lightbox
    ? (lightbox.message.subscription_id
        ? previews[`${lightbox.message.subscription_id}::${lightbox.att.id}`]
        : undefined) ?? previews[lightbox.att.id]
    : undefined;

  const lightboxDialog = (
    <Dialog
      open={Boolean(lightbox)}
      onOpenChange={(open) => {
        if (!open) {
          setLightbox(null);
          setCopiedLightboxPath(false);
        }
      }}
    >
      <DialogContent className="max-w-2xl">
        <DialogHeader>
          <DialogTitle className="truncate pr-6 text-sm">
            {lightbox?.att.name || '图片预览'}
          </DialogTitle>
          <DialogDescription className="text-[11px]">
            {lightbox ? `${lightbox.att.mimeType} | ${formatFileSize(lightbox.att.size)}` : ''}
          </DialogDescription>
        </DialogHeader>
        <div className="flex min-h-0 flex-col gap-3 overflow-y-auto p-4">
          {lightbox && lightboxPreview?.dataUrl && (
            <div className="flex max-h-[50dvh] items-center justify-center overflow-auto rounded-md border border-border bg-muted/20 p-2">
              <img
                src={lightboxPreview.dataUrl}
                alt={lightbox.att.name}
                className="max-h-[46dvh] w-auto max-w-full rounded object-contain"
              />
            </div>
          )}
          {lightbox && lightboxPreview?.localPath && (
            <div className="flex items-center justify-between gap-2 rounded-md border border-border bg-muted/30 px-2.5 py-1.5 text-[11px]">
              <span className="min-w-0 flex-1 truncate font-mono text-muted-foreground">
                {lightboxPreview.localPath}
              </span>
              <Button
                type="button"
                size="xs"
                variant="outline"
                onClick={async () => {
                  const p = lightboxPreview?.localPath || '';
                  if (!p) return;
                  try {
                    await copyTextToClipboard(p);
                    setCopiedLightboxPath(true);
                    toast({ title: '已复制本地路径', description: p });
                    setTimeout(() => setCopiedLightboxPath(false), 1800);
                  } catch {
                    toast({ variant: 'destructive', title: '复制失败', description: p });
                  }
                }}
              >
                {copiedLightboxPath ? <Check className="h-3 w-3" /> : <Copy className="h-3 w-3" />}
                <span>{copiedLightboxPath ? '已复制' : '复制路径'}</span>
              </Button>
            </div>
          )}
        </div>
      </DialogContent>
    </Dialog>
  );

  return {
    previews,
    handleLoadAttachment,
    ensurePreviews,
    clearMissingScopePreviewsForSub,
    openPreviewImage: (att: ChannelAttachmentItem, message: ChannelMessageItem) =>
      setLightbox({ att, message }),
    lightboxDialog,
  };
}
