import { RefreshCw, WifiOff } from 'lucide-react';
import { useEffect, useState } from 'react';
import { BrowserRouter, Navigate, Route, Routes, useNavigate } from 'react-router-dom';
import type { AppState, AuthState } from '../../shared/types';
import { AppShell } from './components/layout/AppShell';
import { BrandMark } from './components/layout/BrandMark';
import { AuthLayout } from './components/setup/AuthLayout';
import { SetupWizard } from './components/setup/SetupWizard';
import { StepPassword } from './components/setup/StepPassword';
import { Button } from './components/ui/Button';
import { Toaster } from './components/ui/Toaster';
import { api, errorMessage } from './lib/api';
import { AppStateProvider, useAppState } from './lib/appState';
import { live } from './lib/live';
import { SessionProvider, useSession } from './lib/session';
import { pendingSetupStep, SETUP_SKIPPED_KEY, type SetupStep } from './lib/setup';
import { HomePage } from './routes/Home';
import { BrainPage, ChatPage, LivePage, MorePage, ResultsPage, SettingsPage, WorkPage } from './routes/lazy';
import { LoginScreen } from './routes/Login';

export function App() {
  return (
    <SessionProvider>
      <BrowserRouter>
        <Root />
      </BrowserRouter>
      <Toaster />
    </SessionProvider>
  );
}

function Root() {
  const { auth, error, reload } = useSession();
  if (!auth) return error ? <BootError error={error} onRetry={reload} /> : <BootScreen />;
  if (!auth.configured) {
    return (
      <AuthLayout appName={auth.appName} wide>
        <StepPassword auth={auth} />
      </AuthLayout>
    );
  }
  if (!auth.authenticated) return <LoginScreen auth={auth} />;
  return <SignedIn auth={auth} />;
}

/** Loads /api/state, starts the live stream, then shows the wizard or the dashboard. */
function SignedIn({ auth }: { auth: AuthState }) {
  const [state, setState] = useState<AppState | null>(null);
  const [error, setError] = useState<unknown>(null);
  const [attempt, setAttempt] = useState(0);

  useEffect(() => {
    const controller = new AbortController();
    setError(null);
    api
      .state(controller.signal)
      .then(setState)
      .catch((err: unknown) => {
        if (!controller.signal.aborted) setError(err);
      });
    return () => controller.abort();
  }, [attempt]);

  useEffect(() => {
    live.start();
    return () => live.stop();
  }, []);

  if (!state) return error ? <BootError error={error} onRetry={() => setAttempt((n) => n + 1)} /> : <BootScreen />;
  return (
    <AppStateProvider initial={state}>
      <Gate auth={auth} />
    </AppStateProvider>
  );
}

function readSkipped(): boolean {
  try {
    return localStorage.getItem(SETUP_SKIPPED_KEY) === '1';
  } catch {
    return false;
  }
}

function Gate({ auth }: { auth: AuthState }) {
  const { state } = useAppState();
  const navigate = useNavigate();
  const [wizard, setWizard] = useState<SetupStep | null>(() => pendingSetupStep(auth, state, readSkipped()));
  if (wizard && wizard !== 'password') {
    return (
      <SetupWizard
        startAt={wizard}
        onDone={() => {
          setWizard(null);
          navigate('/', { replace: true });
        }}
      />
    );
  }
  return (
    <Routes>
      <Route
        path="setup"
        element={
          <SetupWizard
            startAt={(() => {
              const step = pendingSetupStep(auth, state);
              return step && step !== 'password' ? step : 'business';
            })()}
            onDone={() => navigate('/', { replace: true })}
          />
        }
      />
      <Route element={<AppShell />}>
        <Route index element={<HomePage />} />
        <Route path="live" element={<LivePage />} />
        <Route path="chat" element={<ChatPage />} />
        <Route path="results/*" element={<ResultsPage />} />
        <Route path="work/*" element={<WorkPage />} />
        <Route path="brain/*" element={<BrainPage />} />
        <Route path="settings/*" element={<SettingsPage />} />
        <Route path="more" element={<MorePage />} />
        <Route path="*" element={<Navigate to="/" replace />} />
      </Route>
    </Routes>
  );
}

function BootScreen() {
  return (
    <div className="grid min-h-dvh place-items-center" role="status" aria-live="polite">
      <div className="flex flex-col items-center gap-3">
        <BrandMark className="size-12 animate-pulse" />
        <span className="sr-only">Loading Rainmaker</span>
      </div>
    </div>
  );
}

function BootError({ error, onRetry }: { error: unknown; onRetry: () => void }) {
  return (
    <div className="grid min-h-dvh place-items-center px-6">
      <div role="alert" className="flex max-w-sm flex-col items-center gap-3 text-center">
        <span className="grid size-12 place-items-center rounded-full bg-surface-2 text-ink-3">
          <WifiOff className="size-6" aria-hidden />
        </span>
        <h1 className="text-lg font-semibold">Rainmaker is not answering</h1>
        <p className="text-sm text-ink-2">{errorMessage(error)}</p>
        <Button variant="primary" icon={RefreshCw} onClick={onRetry}>
          Try again
        </Button>
      </div>
    </div>
  );
}
