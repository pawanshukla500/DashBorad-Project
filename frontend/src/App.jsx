import { lazy, Suspense, useCallback, useEffect, useRef, useState } from 'react';
import { Navigate, Route, Routes, useLocation } from 'react-router-dom';
import Sidebar from './components/Sidebar';
import FilterBar from './components/FilterBar';
import WorkspaceNav from './components/WorkspaceNav';
import ErrorBoundary from './components/ErrorBoundary';
import ServiceStatusBanner from './components/ServiceStatusBanner';
import AgentSignInBanner from './components/AgentSignInBanner';
import { SkeletonChart, SkeletonKpiGrid, SkeletonTable } from './components/Skeleton';
import RefreshingBanner from './components/RefreshingBanner';
import { FilterProvider, useFilters } from './context/FilterContext';
import { AuthProvider, useAuth } from './context/AuthContext';
import { OPS_ROLES, EXPORT_ROLES, workspaceForPath } from './navigation';
import { hasRole } from './utils/roles';
import { legacyFeeAuditHref } from './utils/paymentCheckLinks';

const Dashboard = lazy(() => import('./pages/Dashboard'));
const SalesPage = lazy(() => import('./pages/SalesPage'));
const ReturnsPage = lazy(() => import('./pages/ReturnsPage'));
const ReturnTrackingPage = lazy(() => import('./pages/ReturnTrackingPage'));
const ProfitAnalysisPage = lazy(() => import('./pages/ProfitAnalysisPage'));
const MarketplaceAnalysisPage = lazy(() => import('./pages/MarketplaceAnalysisPage'));
const CashFlowPage = lazy(() => import('./pages/CashFlowPage'));
const CalculatorPage = lazy(() => import('./pages/CalculatorPage'));
const StatementPage = lazy(() => import('./pages/StatementPage'));
const OrderLifecyclePage = lazy(() => import('./pages/OrderLifecyclePage'));
const PaymentReconciliationPage = lazy(() => import('./pages/PaymentReconciliationPage'));
const OutstandingPaymentsPage = lazy(() => import('./pages/OutstandingPaymentsPage'));
const UploadPage = lazy(() => import('./pages/UploadPage'));
const RateCardConfigPage = lazy(() => import('./pages/RateCardConfigPage'));
const AmazonFcSettingsPage = lazy(() => import('./pages/AmazonFcSettings'));
const InsightsPage = lazy(() => import('./pages/InsightsPage'));
const ExceptionInboxPage = lazy(() => import('./pages/ExceptionInboxPage'));
const ChargesConfigPage = lazy(() => import('./pages/ChargesConfigPage'));
const AdminCenterPage = lazy(() => import('./pages/AdminCenterPage'));
const AuditLogPage = lazy(() => import('./pages/AuditLogPage'));
const LoginPage = lazy(() => import('./pages/LoginPage'));
const SorMyntraJabongPage   = lazy(() => import('./pages/Sor/SorMyntraJabongPage'));
const SorZeptoPage          = lazy(() => import('./pages/Sor/SorZeptoPage'));
const SorRelianceAjioPage   = lazy(() => import('./pages/Sor/SorRelianceAjioPage'));
const SorCocobluPage        = lazy(() => import('./pages/Sor/SorCocobluPage'));
const SopDataUploadPage     = lazy(() => import('./pages/SopDataUploadPage'));
const DesktopAgentPage = lazy(() => import('./pages/DesktopAgentPage'));
const ApiDocsPage = lazy(() => import('./pages/ApiDocsPage'));

function FullScreenLoader() {
  return (
    <div className="flex min-h-screen flex-col items-center justify-center gap-4 bg-background text-on-surface" role="status" aria-live="polite" aria-busy="true">
      <div className="h-10 w-10 animate-spin rounded-full border-4 border-primary/20 border-t-primary" aria-hidden="true" />
      <div className="text-center">
        <p className="text-sm font-medium">ReconCentral</p>
        {/* Shown before sign-in is known and while the login page loads, so it names no workspace. */}
        <p className="mt-1 text-xs text-secondary">Loading…</p>
      </div>
    </div>
  );
}

function AccessNotGranted({ email, onSignOut }) {
  return (
    <div className="flex min-h-screen items-center justify-center bg-canvas px-4" role="alert">
      <div className="w-full max-w-md rounded-xl border border-border bg-surface p-6 text-center shadow-sm">
        <span className="material-symbols-outlined text-[32px] text-outline" aria-hidden="true">lock</span>
        <h1 className="mt-2 font-display text-lg font-semibold text-ink">Access not granted yet</h1>
        <p className="mt-2 text-sm text-secondary">
          <span className="font-medium text-ink">{email}</span> is signed in but is not in the ReconCentral team directory.
          Ask an administrator to add this account in Admin Center, then sign in again.
        </p>
        <button
          type="button"
          onClick={onSignOut}
          className="mt-5 inline-flex items-center gap-1.5 rounded-lg bg-primary px-4 py-2 text-sm font-medium text-on-primary hover:bg-indigo-dark focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary/40 focus-visible:ring-offset-2"
        >
          Sign out
        </button>
      </div>
    </div>
  );
}

function PageLoader() {
  // A token-driven skeleton that mirrors the layout of the heaviest pages
  // (Dashboard, ProfitAnalysis, OutstandingPayments). Showing a real-shaped
  // placeholder removes the "blank screen then big content shift" feel on the
  // first paint after the JS chunk is fetched.
  return (
    <div className="space-y-5" role="status" aria-live="polite" aria-busy="true">
      <div className="space-y-2">
        <div className="h-6 w-48 animate-pulse rounded-md bg-surface-container-low" />
        <div className="h-3 w-72 animate-pulse rounded-md bg-surface-container-low" />
      </div>
      <SkeletonKpiGrid count={4} />
      <div className="grid grid-cols-1 gap-5 xl:grid-cols-3">
        <SkeletonChart height="h-72" className="xl:col-span-2" />
        <SkeletonChart height="h-72" />
      </div>
      <SkeletonTable rows={6} />
    </div>
  );
}

function UserMenu({ user, onLogout }) {
  const [open, setOpen] = useState(false);
  const ref = useRef(null);

  useEffect(() => {
    if (!open) return undefined;
    const onDoc = (event) => {
      if (ref.current && !ref.current.contains(event.target)) setOpen(false);
    };
    const onKey = (event) => {
      if (event.key === 'Escape') setOpen(false);
    };
    document.addEventListener('mousedown', onDoc);
    document.addEventListener('keydown', onKey);
    return () => {
      document.removeEventListener('mousedown', onDoc);
      document.removeEventListener('keydown', onKey);
    };
  }, [open]);

  return (
    <div className="relative" ref={ref}>
      <button
        type="button"
        onClick={() => setOpen(v => !v)}
        aria-expanded={open}
        aria-haspopup="menu"
        aria-label="Open user menu"
        className="flex items-center gap-2 rounded-lg py-1 pl-1 pr-2 transition-colors hover:bg-surface-container-low focus-visible:ring-2 focus-visible:ring-primary/40"
      >
        <div className="flex h-8 w-8 shrink-0 items-center justify-center rounded-full bg-primary-container text-on-primary-container font-sans text-body-sm font-medium">
          {user?.username?.charAt(0).toUpperCase() || 'U'}
        </div>
        <div className="hidden md:block text-left">
          <p className="font-sans text-body-sm font-medium text-ink leading-4">{user?.username || 'User'}</p>
          <p className="font-sans text-2xs capitalize text-secondary leading-4">{user?.role || 'viewer'}</p>
        </div>
      </button>
      {open && (
        <div
          role="menu"
          className="absolute right-0 top-full z-50 mt-1 w-44 rounded-lg border border-border bg-surface py-1"
        >
          <button
            type="button"
            role="menuitem"
            onClick={() => { setOpen(false); onLogout(); }}
            className="w-full px-3 py-2 text-left font-sans text-body-sm font-medium text-secondary transition-colors hover:bg-surface-container-low hover:text-ink focus-visible:ring-2 focus-visible:ring-primary/40"
          >
            Log out
          </button>
        </div>
      )}
    </div>
  );
}

function AppChrome({ onOpenSidebar, user, onLogout }) {
  const { pathname } = useLocation();
  const workspace = workspaceForPath(pathname, user?.role === 'admin');

  return (
    <header className="sticky top-0 z-30 bg-surface/95 backdrop-blur-md border-b border-border">
      <div className="flex h-[52px] items-center gap-3 px-4 md:px-6">
        <button
          type="button"
          onClick={onOpenSidebar}
          aria-label="Open navigation"
          className="lg:hidden rounded-lg p-2 text-secondary transition-colors hover:bg-surface-container-low focus-visible:ring-2 focus-visible:ring-primary/40"
        >
          <span className="material-symbols-outlined" aria-hidden="true">menu</span>
        </button>

        <h2 className="hidden sm:block shrink-0 font-display text-headline-md font-semibold text-ink">
          {workspace.label}
        </h2>

        <WorkspaceNav />

        <div className="ml-auto shrink-0">
          <UserMenu user={user} onLogout={onLogout} />
        </div>
      </div>
      <FilterBar />
    </header>
  );
}

function LegacyFeeAuditRedirect() {
  const { filters } = useFilters();
  return <Navigate to={legacyFeeAuditHref(filters?.marketplace)} replace />;
}

function AppRoutes({ user }) {
  return (
    <Routes>
      <Route path="/" element={<Dashboard />} />
      <Route path="/sales" element={<SalesPage />} />
      <Route path="/returns" element={<ReturnsPage />} />
      <Route
        path="/return-tracking"
        element={hasRole(user.role, OPS_ROLES) ? <ReturnTrackingPage /> : <Navigate to="/returns" replace />}
      />
      {/* P&L Summary merged into Profit & Loss (/profit-analysis). */}
      <Route path="/profit-loss" element={<Navigate to="/profit-analysis" replace />} />
      <Route path="/profit-analysis" element={<ProfitAnalysisPage />} />
      <Route path="/marketplace-analysis" element={<MarketplaceAnalysisPage />} />
      <Route path="/cash-flow" element={<CashFlowPage />} />
      <Route path="/calculator" element={<CalculatorPage />} />
      <Route path="/payments" element={<PaymentReconciliationPage />} />
      <Route path="/outstanding-payments" element={<OutstandingPaymentsPage />} />
      <Route path="/statement" element={<StatementPage />} />
      <Route path="/unified-linkup" element={<OrderLifecyclePage />} />
      {/* The fee audit lives on Payment Check; old bookmarks land on its marketplace tab. */}
      <Route path="/rate-audit" element={<LegacyFeeAuditRedirect />} />
      <Route path="/amazon-reconciliation" element={<Navigate to="/payments?mp=amazon" replace />} />
      <Route
        path="/upload"
        element={hasRole(user.role, OPS_ROLES) ? <UploadPage /> : <Navigate to="/" replace />}
      />
      {/* SOR Level Payment Reco — invoice-level reconciliation per portal.
          analyst+ only; viewers (below EXPORT_ROLES) redirect to the
          Dashboard. /sor itself redirects to the largest portal
          (Myntra Jabong) so the Sidebar click never lands on an empty page. */}
      <Route path="/sor" element={<Navigate to="/sor/myntra-jabong" replace />} />
      <Route path="/sor/myntra-jabong" element={hasRole(user.role, EXPORT_ROLES) ? <SorMyntraJabongPage /> : <Navigate to="/" replace />} />
      <Route path="/sor/zepto"         element={hasRole(user.role, EXPORT_ROLES) ? <SorZeptoPage />        : <Navigate to="/" replace />} />
      <Route path="/sor/reliance-ajio" element={hasRole(user.role, EXPORT_ROLES) ? <SorRelianceAjioPage /> : <Navigate to="/" replace />} />
      <Route path="/sor/cocoblu"       element={hasRole(user.role, EXPORT_ROLES) ? <SorCocobluPage />      : <Navigate to="/" replace />} />
      <Route
        path="/rate-card-config"
        element={user.role === 'admin' ? <RateCardConfigPage /> : <Navigate to="/upload" replace />}
      />
      <Route path="/rate-card" element={<Navigate to="/rate-card-config" replace />} />
      <Route
        path="/desktop-agent"
        element={hasRole(user.role, OPS_ROLES) ? <DesktopAgentPage /> : <Navigate to="/" replace />}
      />
      <Route path="/sop" element={<Navigate to="/sop/data-upload" replace />} />
      <Route path="/sop/data-upload" element={<SopDataUploadPage />} />
      <Route path="/insights" element={<InsightsPage />} />
      <Route path="/exceptions" element={<ExceptionInboxPage />} />
      <Route
        path="/charges"
        element={user.role === 'admin' ? <ChargesConfigPage /> : <Navigate to="/" replace />}
      />
      <Route
        path="/settings/amazon-fc"
        element={user.role === 'admin' ? <AmazonFcSettingsPage /> : <Navigate to="/" replace />}
      />
      <Route
        path="/admin-center"
        element={user.role === 'admin' ? <AdminCenterPage /> : <Navigate to="/" replace />}
      />
      <Route
        path="/audit-log"
        element={user.role === 'admin' ? <AuditLogPage /> : <Navigate to="/" replace />}
      />
      <Route path="*" element={<Navigate to="/" replace />} />
    </Routes>
  );
}

function AppContent() {
  const { user, loading, logout } = useAuth();
  const { pathname } = useLocation();
  const [sidebarOpen, setSidebarOpen] = useState(false);
  const closeSidebar = useCallback(() => setSidebarOpen(false), []);

  if (loading) return <FullScreenLoader />;

  if (!user) {
    // The login page is a lazy chunk too: a stale or failed chunk must land
    // on the recoverable boundary, not crash the whole app.
    return (
      <ErrorBoundary>
        <Suspense fallback={<FullScreenLoader />}>
          <LoginPage />
        </Suspense>
      </ErrorBoundary>
    );
  }

  if (!user.accessGranted) return <AccessNotGranted email={user.email} onSignOut={logout} />;

  return (
    <div className="bg-canvas text-ink h-screen flex overflow-hidden font-sans selection:bg-primary-container selection:text-on-primary-container">
      <a href="#main-content" className="sr-only focus:not-sr-only focus:fixed focus:left-4 focus:top-4 focus:z-[100] focus:rounded-lg focus:bg-primary focus:px-3 focus:py-2 focus:text-sm focus:font-medium focus:text-on-primary">
        Skip to content
      </a>
      <RefreshingBanner />
      <Sidebar open={sidebarOpen} onClose={closeSidebar} />

      <div className="flex-1 flex flex-col min-h-0 relative w-full lg:w-[calc(100%-16rem)]">
        <AppChrome
          onOpenSidebar={() => setSidebarOpen(true)}
          user={user}
          onLogout={logout}
        />
        <ServiceStatusBanner />
        {hasRole(user.role, EXPORT_ROLES) && <AgentSignInBanner canOpen={hasRole(user.role, OPS_ROLES)} />}

        <main id="main-content" className="flex-1 pt-5 px-4 md:px-6 lg:px-container-padding pb-container-padding bg-transparent overflow-y-auto" tabIndex={-1}>
          <ErrorBoundary resetKey={pathname}>
            <Suspense fallback={<PageLoader />}>
              <AppRoutes user={user} />
            </Suspense>
          </ErrorBoundary>
        </main>
      </div>
    </div>
  );
}

export default function App() {
  const { pathname } = useLocation();
  // The API documentation is the one public page, so it stays outside AuthProvider.
  if (/^\/docs\/?$/.test(pathname)) {
    return (
      <ErrorBoundary>
        <Suspense fallback={<FullScreenLoader />}>
          <ApiDocsPage />
        </Suspense>
      </ErrorBoundary>
    );
  }
  return (
    <AuthProvider>
      <FilterProvider>
        <AppContent />
      </FilterProvider>
    </AuthProvider>
  );
}
