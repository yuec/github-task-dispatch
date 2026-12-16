import { Layers, Sparkles } from 'lucide-react';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import {
  Card,
  CardContent,
  CardDescription,
  CardFooter,
  CardHeader,
  CardTitle,
} from '@/components/ui/card';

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
  return (
    <div className="mx-auto flex w-full max-w-2xl flex-col gap-4 py-4">
      <div className="space-y-1">
        <h2 className="text-base font-semibold tracking-tight">
          为 <span className="font-mono">{repo}</span> 选择协作模式
        </h2>
        <p className="text-xs text-muted-foreground">
          选择一套最适合当前仓库的派发方式，后续随时可在顶栏仓库菜单升级或调整。
        </p>
      </div>

      <div className="grid grid-cols-1 gap-3 md:grid-cols-2">
        <Card className="flex flex-col justify-between">
          <CardHeader>
            <div className="flex items-center justify-between gap-2">
              <CardTitle className="flex items-center gap-1.5">
                <Sparkles className="h-4 w-4 text-emerald-500" />
                <span>极简模式</span>
              </CardTitle>
              <Badge variant="success">推荐小项目 / 零改仓</Badge>
            </div>
            <CardDescription className="pt-1 leading-relaxed">
              无需给仓库创建标签或配置文件，来活自动新开独立窗口，10 秒即可跑通。
            </CardDescription>
          </CardHeader>
          <CardContent className="space-y-1 text-xs text-muted-foreground">
            <div>1. Coder：自动承接所有开放 Issue 编码并提 PR</div>
            <div>2. Reviewer：自动审查所有开放 PR 并给出结论</div>
          </CardContent>
          <CardFooter>
            <Button onClick={onApplySimple} disabled={busy} className="w-full">
              启用极简模式
            </Button>
          </CardFooter>
        </Card>

        <Card className="flex flex-col justify-between">
          <CardHeader>
            <div className="flex items-center justify-between gap-2">
              <CardTitle className="flex items-center gap-1.5">
                <Layers className="h-4 w-4 text-indigo-500" />
                <span>Factory v3 多角色流水线</span>
              </CardTitle>
              <Badge variant="info">标准工程流</Badge>
            </div>
            <CardDescription className="pt-1 leading-relaxed">
              Control / Planner / Sensor / Worker Pool / Judge 五角色按阶段流转协作。
            </CardDescription>
          </CardHeader>
          <CardContent className="space-y-1 text-xs text-muted-foreground">
            <div>1. 支持 23 个标准阶段标签与 Best-of-2 双 Coder 并行</div>
            <div>2. 支持向导一键补齐 GitHub 标签与本地脚手架</div>
          </CardContent>
          <CardFooter>
            <Button
              variant="secondary"
              onClick={onOpenFactoryInit}
              disabled={busy}
              className="w-full"
            >
              配置 Factory v3
            </Button>
          </CardFooter>
        </Card>
      </div>

      <div className="pt-1 text-center">
        <Button variant="link" size="xs" onClick={onOpenCreateCustom}>
          或手动创建一个自定义角色
        </Button>
      </div>
    </div>
  );
}
