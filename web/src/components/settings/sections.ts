import { Bell, Bot, Building2, Gauge, KeyRound, MonitorSmartphone, Package, ShieldCheck, type LucideIcon } from 'lucide-react';

export type SettingsSectionId = 'product' | 'ai' | 'autonomy' | 'business' | 'accounts' | 'browser' | 'notifications' | 'system';

export interface SettingsSectionMeta {
  id: SettingsSectionId;
  label: string;
  icon: LucideIcon;
  /** One line under the title: what lives here. */
  description: string;
}

export const SETTINGS_SECTIONS: readonly SettingsSectionMeta[] = [
  { id: 'product', label: 'Product', icon: Package, description: 'What it sells: website, files, goal, brief and strategy' },
  { id: 'ai', label: 'AI and spend', icon: Bot, description: 'Provider keys, models per job, what it costs' },
  { id: 'autonomy', label: 'Autonomy and limits', icon: Gauge, description: 'How independent it is, budget, pace, learning' },
  { id: 'business', label: 'Business identity', icon: Building2, description: 'The details it uses to sign up and sign messages' },
  { id: 'accounts', label: 'Accounts', icon: KeyRound, description: 'Logins the agent made or was given' },
  { id: 'browser', label: 'Browser', icon: MonitorSmartphone, description: 'The cloud browser, remote address, sign-outs' },
  { id: 'notifications', label: 'Notifications', icon: Bell, description: 'Where it pings you when it needs you' },
  { id: 'system', label: 'Security and system', icon: ShieldCheck, description: 'Password, sign out, storage and health' },
];

export function sectionMeta(id: string | undefined): SettingsSectionMeta | null {
  return SETTINGS_SECTIONS.find((s) => s.id === id) ?? null;
}
