import { Moon, Sun, SunMoon } from 'lucide-react';
import { useTheme, type ThemePref } from '../../lib/theme';
import { Segmented } from '../ui/Segmented';

const OPTIONS = [
  { value: 'system', label: 'Auto', icon: SunMoon },
  { value: 'light', label: 'Light', icon: Sun },
  { value: 'dark', label: 'Dark', icon: Moon },
] as const satisfies readonly { value: ThemePref; label: string; icon: typeof Sun }[];

export function ThemeToggle({ className }: { className?: string }) {
  const { pref, setPref } = useTheme();
  return <Segmented label="Theme" value={pref} options={OPTIONS} onChange={setPref} className={className} />;
}
