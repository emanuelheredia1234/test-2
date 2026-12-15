import {
  Brain,
  ChartNoAxesColumn,
  Ellipsis,
  House,
  ListTodo,
  MessageCircle,
  MonitorPlay,
  Settings,
  type LucideIcon,
} from 'lucide-react';

export interface NavItem {
  to: string;
  label: string;
  icon: LucideIcon;
  /** Extra paths that light this item up (the phone "More" tab covers Work/Brain/Settings). */
  alsoActive?: readonly string[];
}

export const HOME: NavItem = { to: '/', label: 'Home', icon: House };
export const LIVE: NavItem = { to: '/live', label: 'Live', icon: MonitorPlay };
export const CHAT: NavItem = { to: '/chat', label: 'Chat', icon: MessageCircle };
export const RESULTS: NavItem = { to: '/results', label: 'Results', icon: ChartNoAxesColumn };
export const WORK: NavItem = { to: '/work', label: 'Work', icon: ListTodo };
export const BRAIN: NavItem = { to: '/brain', label: 'Brain', icon: Brain };
export const SETTINGS: NavItem = { to: '/settings', label: 'Settings', icon: Settings };
export const MORE: NavItem = { to: '/more', label: 'More', icon: Ellipsis, alsoActive: ['/work', '/brain', '/settings'] };

/** Bottom tab bar on phones. */
export const TAB_ITEMS: readonly NavItem[] = [HOME, LIVE, CHAT, RESULTS, MORE];
/** Sidebar on wide screens. */
export const SIDEBAR_ITEMS: readonly NavItem[] = [HOME, LIVE, CHAT, RESULTS, WORK, BRAIN, SETTINGS];
/** Listed on the phone "More" page. */
export const MORE_ITEMS: readonly NavItem[] = [WORK, BRAIN, SETTINGS];

export function isActive(item: NavItem, pathname: string): boolean {
  const match = (p: string) => (p === '/' ? pathname === '/' : pathname === p || pathname.startsWith(`${p}/`));
  return match(item.to) || (item.alsoActive ?? []).some(match);
}

const TITLES: [string, string][] = [
  ['/live', 'Live browser'],
  ['/chat', 'Chat'],
  ['/results', 'Results'],
  ['/work', 'Work'],
  ['/brain', 'Brain'],
  ['/settings', 'Settings'],
  ['/more', 'More'],
];

export function titleFor(pathname: string): string {
  return TITLES.find(([p]) => pathname === p || pathname.startsWith(`${p}/`))?.[1] ?? 'Home';
}
