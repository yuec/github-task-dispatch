import { splitCsv } from '@/lib/utils';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select';
import { Switch } from '@/components/ui/switch';
import type { SlackChannelController } from './useSlackChannelController';

interface RulesFieldsProps {
  ctl: SlackChannelController;
  showEscalation: boolean;
}

export function RulesFields({ ctl, showEscalation }: RulesFieldsProps) {
  return (
    <div className="space-y-3">
      <div className="space-y-1.5">
        <Label>唤醒规则</Label>
        <Select
          value={ctl.triggerMode}
          onValueChange={(v) => {
            const next = v as 'all' | 'mention' | 'keyword';
            ctl.setTriggerTouched(true);
            if (ctl.view === 'manage') {
              void ctl.applyConfig({ triggerMode: next });
            } else {
              ctl.setTriggerMode(next);
            }
          }}
        >
          <SelectTrigger>
            <SelectValue />
          </SelectTrigger>
          <SelectContent>
            <SelectItem value="all">频道内所有消息（私有频道推荐）</SelectItem>
            <SelectItem value="mention">仅 @Control 或私聊</SelectItem>
            <SelectItem value="keyword">包含关键词或 @Control</SelectItem>
          </SelectContent>
        </Select>

        {ctl.triggerMode === 'keyword' && (
          <div className="flex items-center gap-1.5">
            <Input
              value={ctl.keywordsCsv}
              onChange={(e) => ctl.setKeywordsCsv(e.target.value)}
              onBlur={() => {
                if (ctl.view === 'manage') {
                  void ctl.flushPendingKeywords();
                }
              }}
              placeholder="关键词 (逗号分隔，如: 阻塞, 审批, 发布)"
              className="flex-1"
            />
            {ctl.view === 'manage' && (
              <Button
                type="button"
                size="xs"
                variant="outline"
                disabled={ctl.saving}
                onMouseDown={(e) => e.preventDefault()}
                onClick={() =>
                  void ctl.applyConfig({ triggerKeywords: splitCsv(ctl.keywordsCsv) })
                }
              >
                保存关键词
              </Button>
            )}
          </div>
        )}
      </div>

      {showEscalation && (
        <div className="flex items-center justify-between gap-3 rounded-lg border border-border px-3 py-2.5">
          <div className="space-y-0.5">
            <Label
              htmlFor="slack-rules-notify-escalation"
              className="cursor-pointer font-medium text-foreground"
            >
              阻塞与审批提醒
            </Label>
            <div className="text-[11px] text-muted-foreground">
              遇到 stage:blocked 或待审批时在频道里提醒你
            </div>
          </div>
          <Switch
            id="slack-rules-notify-escalation"
            aria-label="阻塞与审批提醒"
            checked={ctl.notifyOnEscalation}
            onCheckedChange={(checked) => {
              if (ctl.view === 'manage') {
                void ctl.applyConfig({ notifyOnEscalation: checked });
              } else {
                ctl.setNotifyOnEscalation(checked);
              }
            }}
          />
        </div>
      )}
    </div>
  );
}
