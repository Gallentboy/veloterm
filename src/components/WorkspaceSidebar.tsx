import { Activity, ArrowLeftRight, Boxes, Cloud, Command, Cylinder, Database, FileCode, FileDiff, FolderSync, FolderTree, Globe, History, House, ListChecks, Network, Package, PackageOpen, Radio, Server, Settings, TableProperties, Terminal, Waypoints, Webhook, Wrench } from 'lucide-react';
import type { LucideIcon } from 'lucide-react';
import type { ComponentType } from 'react';
import { useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { ControlHintTooltip } from '@/components/ControlHintTooltip';
import { SidebarMenuButton } from '@/components/SidebarMenuButton';
import { JsScriptIcon, SchedulerBrandIcon } from '@/components/common/BrandIcons';
import { Button } from '@/components/ui/button';
import { cn } from '@/lib/utils';
import {
  getSidebarMenuConfig,
  normalizeSidebarOrder,
  SIDEBAR_VISIBILITY_EVENT,
} from '@/services/sidebarVisibility';

export type Page = 'home' | 'terminal' | 'editor' | 'files' | 'fileDiff' | 'archiveEditor' | 'devTools' | 'serverOps' | 'liveTail' | 'portForwards' | 's3Browser' | 'httpClient' | 'hosts' | 'groups' | 'commands' | 'dbhosts' | 'db' | 'zk' | 'zkhosts' | 'relays' | 'history' | 'batchExec' | 'jsScript' | 'scheduler' | 'webhook' | 'maven' | 'grpc' | 'settings';

/** 侧栏导航项（settings 固定展示，不参与可见性配置）。设置页的菜单展示
 *  区块与此清单同源（同一导出），勾选状态经 kv + 事件实时联动。 */
export const SIDEBAR_NAV_ITEMS: Array<{
  page: Page;
  icon: ComponentType<{ className?: string }> | LucideIcon;
  navKey: string;
}> = [
  { page: 'home', icon: House, navKey: 'nav.home' },
  { page: 'terminal', icon: Terminal, navKey: 'nav.terminal' },
  { page: 'editor', icon: FileCode, navKey: 'nav.editor' },
  { page: 'files', icon: FolderSync, navKey: 'nav.files' },
  { page: 'fileDiff', icon: FileDiff, navKey: 'nav.fileDiff' },
  { page: 'archiveEditor', icon: PackageOpen, navKey: 'nav.archiveEditor' },
  { page: 'devTools', icon: Wrench, navKey: 'nav.devTools' },
  { page: 'serverOps', icon: Activity, navKey: 'nav.serverOps' },
  { page: 'liveTail', icon: Radio, navKey: 'nav.liveTail' },
  { page: 'portForwards', icon: ArrowLeftRight, navKey: 'nav.portForwards' },
  { page: 's3Browser', icon: Cloud, navKey: 'nav.s3Browser' },
  { page: 'httpClient', icon: Globe, navKey: 'nav.httpClient' },
  { page: 'hosts', icon: Server, navKey: 'nav.hosts' },
  { page: 'relays', icon: Waypoints, navKey: 'nav.relays' },
  { page: 'history', icon: History, navKey: 'nav.history' },
  { page: 'batchExec', icon: ListChecks, navKey: 'nav.batchExec' },
  { page: 'jsScript', icon: JsScriptIcon, navKey: 'nav.jsScript' },
  { page: 'scheduler', icon: SchedulerBrandIcon, navKey: 'nav.scheduler' },
  { page: 'webhook', icon: Webhook, navKey: 'nav.webhook' },
  { page: 'maven', icon: Package, navKey: 'nav.maven' },
  { page: 'grpc', icon: Network, navKey: 'nav.grpc' },
  { page: 'groups', icon: FolderTree, navKey: 'nav.groups' },
  { page: 'commands', icon: Command, navKey: 'nav.commands' },
  { page: 'zkhosts', icon: Boxes, navKey: 'nav.zkHosts' },
  { page: 'dbhosts', icon: Cylinder, navKey: 'nav.dbHosts' },
  { page: 'db', icon: TableProperties, navKey: 'nav.db' },
  { page: 'zk', icon: Database, navKey: 'nav.zk' },
];

interface WorkspaceSidebarProps {
  activePage: Page;
  onPageChange: (page: Page) => void;
  className?: string;
}

/** 左侧导航栏（结构移植自 ZCode WorkspaceSidebar）：顶部拖拽条 + 导航 + 右下角设置入口。
 *  菜单项可在设置页配置隐藏（默认全部展示，实时联动）。 */
export function WorkspaceSidebar({ activePage, onPageChange, className }: WorkspaceSidebarProps) {
  const { t } = useTranslation();
  const [menuConfig, setMenuConfig] = useState(() => getSidebarMenuConfig());

  useEffect(() => {
    const onChanged = () => setMenuConfig(getSidebarMenuConfig());
    window.addEventListener(SIDEBAR_VISIBILITY_EVENT, onChanged);
    return () => window.removeEventListener(SIDEBAR_VISIBILITY_EVENT, onChanged);
  }, []);

  // 渲染顺序 = 配置顺序（缺失项/新菜单按内置顺序补齐尾），隐藏项过滤
  const orderedItems = normalizeSidebarOrder(
    menuConfig,
    SIDEBAR_NAV_ITEMS.map(({ page }) => page),
  )
    .map((page) => SIDEBAR_NAV_ITEMS.find((item) => item.page === page))
    .filter((item): item is (typeof SIDEBAR_NAV_ITEMS)[number] => item != null)
    .filter(({ page }) => !menuConfig.hidden.includes(page));

  return (
    <aside className={cn('flex h-full flex-col select-none overflow-hidden', className)}>
      {/* 顶部拖拽条：macOS 原生红绿灯悬浮在这条区域上（h-12 与 Header 同高） */}
      <div className="h-12 shrink-0" data-tauri-drag-region />

      {/* 导航容器：内容超出时独立上下滚动，底部设置栏始终固定 */}
      <nav
        className="flex min-h-0 flex-1 flex-col gap-1 overflow-y-auto px-2 py-3"
        data-tauri-drag-region
      >
        {orderedItems.map(({ page, icon, navKey }) => (
          <SidebarMenuButton
            key={page}
            icon={icon}
            label={t(navKey)}
            active={activePage === page}
            onClick={() => onPageChange(page)}
          />
        ))}
      </nav>

      {/* 底部：设置入口靠右下角（ZCode 侧栏底部布局，无分隔线）；tooltip 右对齐避免被侧栏裁剪 */}
      <footer className="flex shrink-0 items-center justify-end p-2 pr-3">
        <ControlHintTooltip title={t('header.settings')} side="top" align="end">
          <Button
            variant="ghost"
            size="icon-md"
            aria-label={t('header.settings')}
            aria-current={activePage === 'settings' ? 'page' : undefined}
            onClick={() => onPageChange('settings')}
            className={cn(activePage === 'settings' && 'bg-hover')}
          >
            <Settings />
          </Button>
        </ControlHintTooltip>
      </footer>
    </aside>
  );
}
