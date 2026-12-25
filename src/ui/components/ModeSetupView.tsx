import * as React from 'react';
import { ChevronDown, ChevronRight, Layers, Sparkles } from 'lucide-react';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from '@/components/ui/collapsible';
import { RadioCard, RadioGroup } from '@/components/ui/radio-group';

interface ModeSetupViewProps {
  repo: string;
  busy: boolean;
  onApplySimple: () => void;
  onOpenFactoryInit: () => void;
  onOpenCreateCustom: () => void;
}

export function ModeSetupView({
  repo,
  busy,
  onApplySimple,
  onOpenFactoryInit,
  onOpenCreateCustom,
}: ModeSetupViewProps) {
  const [mode, setMode] = React.useState<'simple' | 'factory'>('simple');
  const [otherOpen, setOtherOpen] = React.useState(false);

  const handleContinue = () => {
    if (mode === 'simple') {
      onApplySimple();
    } else {
      onOpenFactoryInit();
    }
  };

  return (
    <div className="mx-auto flex w-full max-w-lg flex-col gap-3 py-4">
      <div className="space-y-1">
        <h2 className="text-sm font-semibold tracking-tight">
          为 <span className="font-mono">{repo}</span> 选择协作模式
        </h2>
        <p className="text-xs text-muted-foreground">
          选择一套适配当前仓库的工作流，后续随时可在顶栏「设置」调整。
        </p>
      </div>

      <RadioGroup
        value={mode}
        onValueChange={(v) => setMode(v as 'simple' | 'factory')}
        className="gap-2.5"
      >
        <RadioCard value="simple">
          <div className="space-y-1.5">
            <div className="flex flex-wrap items-center justify-between gap-1.5">
              <span className="flex items-center gap-1.5 text-xs font-semibold">
                <Sparkles className="h-3.5 w-3.5 text-emerald-500" />
                <span>极简模式</span>
              </span>
              <Badge variant="success">推荐</Badge>
            </div>
            <ul className="space-y-0.5 text-[11px] leading-relaxed text-muted-foreground">
              <li>1. 无需改动仓库或创建标签，10 秒即可运行</li>
              <li>2. Coder 承接全部开放 Issue，Reviewer 审查全部 PR</li>
            </ul>
          </div>
        </RadioCard>

        <RadioCard value="factory">
          <div className="space-y-1.5">
            <div className="flex flex-wrap items-center justify-between gap-1.5">
              <span className="flex items-center gap-1.5 text-xs font-semibold">
                <Layers className="h-3.5 w-3.5 text-indigo-500" />
                <span>Factory v3 多角色流水线</span>
              </span>
              <Badge variant="info">标准工程流</Badge>
            </div>
            <ul className="space-y-0.5 text-[11px] leading-relaxed text-muted-foreground">
              <li>1. 五角色按 stage:* 标签流转，支持 Best-of-2 并行</li>
              <li>2. 向导一步补齐 23 个标准标签与本地 factory/ 脚手架</li>
            </ul>
          </div>
        </RadioCard>
      </RadioGroup>

      <Button onClick={handleContinue} disabled={busy} className="w-full">
        继续
      </Button>

      <Collapsible open={otherOpen} onOpenChange={setOtherOpen} className="pt-1">
        <div className="flex justify-center">
          <CollapsibleTrigger asChild>
            <Button variant="ghost" size="xs" className="text-muted-foreground">
              {otherOpen ? (
                <ChevronDown className="h-3.5 w-3.5" />
              ) : (
                <ChevronRight className="h-3.5 w-3.5" />
              )}
              <span>其他方式</span>
            </Button>
          </CollapsibleTrigger>
        </div>
        <CollapsibleContent className="pt-1.5 text-center">
          <Button variant="link" size="xs" disabled={busy} onClick={onOpenCreateCustom}>
            手动创建自定义角色
          </Button>
        </CollapsibleContent>
      </Collapsible>
    </div>
  );
}
