import { Link2, Server, X } from 'lucide-react';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import {
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
} from '@/components/ui/card';

export interface HostIdentityGuideCardProps {
  onChooseControlCenter: () => void;
  onChooseThinClient: () => void;
  onDismiss: () => void;
}

export function HostIdentityGuideCard({
  onChooseControlCenter,
  onChooseThinClient,
  onDismiss,
}: HostIdentityGuideCardProps) {
  return (
    <Card
      role="region"
      aria-label="端运行角色引导"
      className="border-primary/25 bg-primary/[0.03]"
    >
      <CardHeader className="pb-2.5">
        <div className="flex items-start justify-between gap-2">
          <div className="flex min-w-0 flex-wrap items-center gap-1.5">
            <CardTitle className="text-sm">首次使用？可先选择本端运行角色</CardTitle>
            <Badge variant="secondary" className="shrink-0 text-[10px]">
              跨端引导
            </Badge>
          </div>
          <Button
            type="button"
            variant="ghost"
            size="xs"
            onClick={onDismiss}
            aria-label="暂不设置并收起引导"
            className="h-6 shrink-0 gap-1 px-1.5 text-[11px] text-muted-foreground"
          >
            <span>暂不设置</span>
            <X className="h-3 w-3" />
          </Button>
        </div>
        <CardDescription className="text-xs leading-relaxed">
          支持任意端（如 Antigravity / Codex / DeepSeek Harness）作为 Control 中心托管，或通过配对码接入已有 Control 协同；不选也可直接在下方接入仓库单机使用。
        </CardDescription>
      </CardHeader>
      <CardContent className="pt-0">
        <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
          <Button
            type="button"
            variant="default"
            onClick={onChooseControlCenter}
            className="h-auto min-h-9 w-full justify-start gap-2.5 px-3 py-2 text-left whitespace-normal"
          >
            <Server className="h-4 w-4 shrink-0" />
            <span className="min-w-0 flex-1">
              <span className="block text-xs font-medium leading-snug">作为 Control 中心</span>
              <span className="block text-[11px] font-normal leading-snug opacity-85">
                本端托管并生成配对码
              </span>
            </span>
          </Button>
          <Button
            type="button"
            variant="outline"
            onClick={onChooseThinClient}
            className="h-auto min-h-9 w-full justify-start gap-2.5 px-3 py-2 text-left whitespace-normal"
          >
            <Link2 className="h-4 w-4 shrink-0 text-primary" />
            <span className="min-w-0 flex-1">
              <span className="block text-xs font-medium leading-snug">接入已有 Control</span>
              <span className="block text-[11px] font-normal leading-snug text-muted-foreground">
                粘贴配对码成为 Thin Client
              </span>
            </span>
          </Button>
        </div>
      </CardContent>
    </Card>
  );
}
