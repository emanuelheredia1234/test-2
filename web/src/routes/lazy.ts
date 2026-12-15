import { lazy } from 'react';

// Screens other than Home load on first visit so the first paint on a phone stays small.
// Each route module keeps a named export; these wrappers adapt it for React.lazy.
export const LivePage = lazy(() => import('./Live').then((m) => ({ default: m.LivePage })));
export const ChatPage = lazy(() => import('./Chat').then((m) => ({ default: m.ChatPage })));
export const ResultsPage = lazy(() => import('./Results').then((m) => ({ default: m.ResultsPage })));
export const WorkPage = lazy(() => import('./Work').then((m) => ({ default: m.WorkPage })));
export const BrainPage = lazy(() => import('./Brain').then((m) => ({ default: m.BrainPage })));
export const SettingsPage = lazy(() => import('./Settings').then((m) => ({ default: m.SettingsPage })));
export const MorePage = lazy(() => import('./More').then((m) => ({ default: m.MorePage })));
