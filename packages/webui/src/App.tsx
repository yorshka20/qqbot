/**
 * Main App - Layout shell with route switching.
 *
 * Pages:
 * - FilesPage: Output resource management
 * - ReportsPage: WeChat report viewing
 */

import {
  BarChart3,
  BookMarked,
  BookOpen,
  Bot,
  Brain,
  Database,
  FileText,
  FolderOpen,
  GitBranch,
  Lightbulb,
  MessageSquare,
  Moon,
  Network,
  ScrollText,
  Sparkles,
  Sun,
  Ticket as TicketIcon,
} from 'lucide-react';
import { type ComponentType, useCallback, useEffect, useRef, useState } from 'react';

import {
  AgentsPage,
  ClusterPage,
  DailyStatsPage,
  DocsPage,
  FilesPage,
  InsightsPage,
  LanPage,
  LogsPage,
  MemoryStatusPage,
  MomentsPage,
  PersonaPage,
  QdrantExplorerPage,
  ReportsPage,
  TicketsPage,
  ZhihuPage,
} from './pages';
import { isActivePage, type PageName, parseHash, type Route, setHash } from './router';

type TabPage = Exclude<PageName, 'report'>;

const NAV_TABS: { page: TabPage; label: string; icon: ComponentType<{ className?: string }> }[] = [
  { page: 'files', label: 'Output 资源', icon: FolderOpen },
  { page: 'docs', label: '文档', icon: BookMarked },
  { page: 'reports', label: '微信报告', icon: FileText },
  { page: 'insights', label: '文章洞察', icon: Lightbulb },
  { page: 'moments', label: '朋友圈', icon: MessageSquare },
  { page: 'zhihu', label: '知乎内容', icon: BookOpen },
  { page: 'qdrant', label: 'Qdrant', icon: Database },
  { page: 'stats', label: '每日统计', icon: BarChart3 },
  { page: 'memory', label: '记忆', icon: Brain },
  { page: 'persona', label: 'Persona', icon: Sparkles },
  { page: 'agents', label: 'Agents', icon: Bot },
  { page: 'cluster', label: 'Cluster', icon: GitBranch },
  { page: 'tickets', label: 'Tickets', icon: TicketIcon },
  { page: 'lan', label: 'LAN', icon: Network },
  { page: 'logs', label: 'Logs', icon: ScrollText },
];

export default function App() {
  const [route, setRoute] = useState<Route>(parseHash);

  // Listen for hash changes (back/forward navigation)
  useEffect(() => {
    const handleHashChange = () => setRoute(parseHash());
    window.addEventListener('hashchange', handleHashChange);
    return () => window.removeEventListener('hashchange', handleHashChange);
  }, []);

  const navigate = useCallback((newRoute: Route) => {
    setRoute(newRoute);
    setHash(newRoute);
  }, []);

  // Dark mode persistence
  const [darkMode, setDarkMode] = useState(() => localStorage.getItem('darkMode') === 'true');
  useEffect(() => {
    document.documentElement.classList.toggle('dark', darkMode);
    localStorage.setItem('darkMode', String(darkMode));
  }, [darkMode]);

  const activeTabRef = useRef<HTMLButtonElement>(null);
  // biome-ignore lint/correctness/useExhaustiveDependencies: re-run when the active tab changes so it scrolls into view in the narrow nav
  useEffect(() => {
    activeTabRef.current?.scrollIntoView({ block: 'nearest', inline: 'nearest' });
  }, [route.page]);

  return (
    <div className="h-dvh overflow-hidden flex flex-col bg-zinc-100 dark:bg-zinc-900 text-zinc-900 dark:text-zinc-100">
      <header className="shrink-0 border-b border-zinc-200 dark:border-zinc-700 bg-white dark:bg-zinc-800">
        <div className="px-2 sm:px-4 py-2 sm:py-3 flex items-center gap-2 sm:gap-4">
          <nav className="flex-1 min-w-0 flex items-center gap-1 overflow-x-auto [scrollbar-width:none] [&::-webkit-scrollbar]:hidden">
            {NAV_TABS.map(({ page, label, icon: Icon }) => {
              const active = isActivePage(route, page);
              return (
                <button
                  key={page}
                  ref={active ? activeTabRef : undefined}
                  type="button"
                  onClick={() => navigate({ page })}
                  className={`shrink-0 whitespace-nowrap px-3 py-1.5 text-sm font-medium rounded-lg transition-colors flex items-center gap-1.5 ${
                    active
                      ? 'bg-zinc-100 dark:bg-zinc-700 text-zinc-900 dark:text-zinc-100'
                      : 'text-zinc-500 dark:text-zinc-400 hover:text-zinc-700 dark:hover:text-zinc-200'
                  }`}
                >
                  <Icon className="w-4 h-4" />
                  {label}
                </button>
              );
            })}
          </nav>

          <button
            type="button"
            onClick={() => setDarkMode((d) => !d)}
            className="shrink-0 p-2 rounded-lg text-zinc-500 dark:text-zinc-400 hover:bg-zinc-100 dark:hover:bg-zinc-700 transition-colors"
            title={darkMode ? 'Switch to light mode' : 'Switch to dark mode'}
          >
            {darkMode ? <Sun className="w-4 h-4" /> : <Moon className="w-4 h-4" />}
          </button>
        </div>
      </header>

      {/* Page content */}
      {route.page === 'files' && <FilesPage />}
      {(route.page === 'reports' || route.page === 'report') && (
        <ReportsPage
          reportId={route.page === 'report' ? route.id : undefined}
          onSelectReport={(id) => navigate({ page: 'report', id })}
          onBack={() => navigate({ page: 'reports' })}
        />
      )}
      {route.page === 'insights' && <InsightsPage />}
      {route.page === 'moments' && <MomentsPage />}
      {route.page === 'zhihu' && <ZhihuPage />}
      {route.page === 'qdrant' && <QdrantExplorerPage />}
      {route.page === 'stats' && <DailyStatsPage />}
      {route.page === 'memory' && <MemoryStatusPage />}
      {route.page === 'persona' && <PersonaPage />}
      {route.page === 'agents' && <AgentsPage />}
      {route.page === 'cluster' && <ClusterPage />}
      {route.page === 'tickets' && <TicketsPage />}
      {route.page === 'lan' && <LanPage />}
      {route.page === 'logs' && <LogsPage />}
      {route.page === 'docs' && <DocsPage />}
    </div>
  );
}
