import { ChevronLeft } from 'lucide-react';
import { useEffect } from 'react';
import { Link, Navigate, Route, Routes, useLocation, useParams } from 'react-router-dom';
import { AccountsSection } from '../components/settings/AccountsSection';
import { AiSection } from '../components/settings/AiSection';
import { AutonomySection } from '../components/settings/AutonomySection';
import { BrowserSection } from '../components/settings/BrowserSection';
import { BusinessSection } from '../components/settings/BusinessSection';
import { NotificationsSection } from '../components/settings/NotificationsSection';
import { ProductSection } from '../components/settings/product/ProductSection';
import { sectionMeta, type SettingsSectionId } from '../components/settings/sections';
import { SettingsProvider } from '../components/settings/SettingsContext';
import { SettingsNav, WithSettings } from '../components/settings/SettingsNav';
import { SystemSection } from '../components/settings/SystemSection';
import { Card } from '../components/ui/Card';
import { PageHeader } from '../components/ui/PageHeader';
import { useMediaQuery } from '../lib/hooks';

const WIDE = '(min-width: 1024px)';

/** Settings: a section index on phones (each section its own sub-screen), a two-column layout on wide screens. */
export function SettingsPage() {
  const wide = useMediaQuery(WIDE);
  return (
    <SettingsProvider>
      <Routes>
        <Route index element={wide ? <Navigate to="product" replace /> : <SettingsIndex />} />
        <Route path=":section" element={<SettingsSection wide={wide} />} />
        <Route path="*" element={<Navigate to="/settings" replace />} />
      </Routes>
    </SettingsProvider>
  );
}

function SettingsIndex() {
  return (
    <div className="flex flex-col gap-4">
      <h1 className="sr-only">Settings</h1>
      <Card className="overflow-hidden">
        <SettingsNav />
      </Card>
    </div>
  );
}

function SectionBody({ id }: { id: SettingsSectionId }) {
  switch (id) {
    case 'product':
      return <ProductSection />;
    case 'accounts':
      return <AccountsSection />;
    case 'system':
      return <SystemSection />;
    case 'ai':
      return <WithSettings>{(s) => <AiSection settings={s} />}</WithSettings>;
    case 'autonomy':
      return <WithSettings>{(s) => <AutonomySection settings={s} />}</WithSettings>;
    case 'business':
      return <WithSettings>{(s) => <BusinessSection settings={s} />}</WithSettings>;
    case 'browser':
      return <WithSettings>{(s) => <BrowserSection settings={s} />}</WithSettings>;
    case 'notifications':
      return <WithSettings>{(s) => <NotificationsSection settings={s} />}</WithSettings>;
  }
}

function SettingsSection({ wide }: { wide: boolean }) {
  const { section } = useParams();
  const meta = sectionMeta(section);
  const { hash } = useLocation();

  // Deep links such as /settings/autonomy#budget scroll to the card once it has rendered.
  useEffect(() => {
    if (!hash) return;
    const id = decodeURIComponent(hash.slice(1));
    const timer = setTimeout(() => document.getElementById(id)?.scrollIntoView({ block: 'start' }), 150);
    return () => clearTimeout(timer);
  }, [hash, section]);

  if (!meta) return <Navigate to="/settings" replace />;
  return (
    <div className="lg:grid lg:grid-cols-[13.5rem_minmax(0,1fr)] lg:items-start lg:gap-8">
      {wide ? (
        <div className="sticky top-8">
          <p className="mb-2 px-3 text-sm font-semibold text-ink-3">Settings</p>
          <SettingsNav compact />
        </div>
      ) : null}
      <div className="flex min-w-0 flex-col gap-4">
        {!wide ? (
          <Link
            to="/settings"
            className="-ml-2 inline-flex min-h-11 w-fit items-center gap-1 rounded-control pl-1 pr-3 text-sm font-medium text-ink-2 hover:bg-surface-2 hover:text-ink"
          >
            <ChevronLeft className="size-5" aria-hidden />
            All settings
          </Link>
        ) : null}
        <PageHeader title={meta.label} subtitle={meta.description} />
        <SectionBody id={meta.id} />
      </div>
    </div>
  );
}
