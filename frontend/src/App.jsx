import { useState, useEffect, lazy, Suspense } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import { Routes, Route, Navigate, useLocation } from 'react-router-dom';
import { useSelector } from 'react-redux';
import ErrorBoundary from './components/ErrorBoundary';
import DashboardLayout from './layouts/DashboardLayout';
const LoginPage = lazy(() => import('./pages/LoginPage'));
const SignupPage = lazy(() => import('./pages/SignupPage'));
const DashboardPage = lazy(() => import('./pages/DashboardPage'));
const POSPage = lazy(() => import('./pages/POSPage'));
const OrdersPage = lazy(() => import('./pages/OrdersPage'));
const MenuPage = lazy(() => import('./pages/MenuPage'));
const TablesPage = lazy(() => import('./pages/TablesPage'));
const CustomersPage = lazy(() => import('./pages/CustomersPage'));
const StaffPage = lazy(() => import('./pages/StaffPage'));
const StaffManagementPage = lazy(() => import('./pages/StaffManagementPage'));
const ReportsPage = lazy(() => import('./pages/ReportsPage'));
const OnlineOrdersPage = lazy(() => import('./pages/OnlineOrdersPage'));
const InventoryPage = lazy(() => import('./pages/InventoryPage'));
const PurchaseOrderPage = lazy(() => import('./pages/PurchaseOrderPage'));
const CentralKitchenPage = lazy(() => import('./pages/CentralKitchenPage'));
const CRMPage = lazy(() => import('./pages/CRMPage'));
const ONDCPage = lazy(() => import('./pages/ONDCPage'));
const DynamicPricingPage = lazy(() => import('./pages/DynamicPricingPage'));
const FestivalModePage = lazy(() => import('./pages/FestivalModePage'));
const FraudDetectionPage = lazy(() => import('./pages/FraudDetectionPage'));
const RosteringPage = lazy(() => import('./pages/RosteringPage'));
const AUIntegrationsPage = lazy(() => import('./pages/AUIntegrationsPage'));
const AggregatorPage = lazy(() => import('./pages/AggregatorPage'));
const PrepTimeAnalyticsPage = lazy(() => import('./pages/PrepTimeAnalyticsPage'));
const EODReportPage = lazy(() => import('./pages/EODReportPage'));
const SuperAdminPage = lazy(() => import('./pages/SuperAdminPage'));
const PlatformAnalyticsPage = lazy(() => import('./pages/PlatformAnalyticsPage'));
const SupportPage = lazy(() => import('./pages/SupportPage'));
const SuperAdminLoginPage = lazy(() => import('./pages/SuperAdminLoginPage'));
const AnnouncementsPage = lazy(() => import('./pages/AnnouncementsPage'));
const ChainDetailPage = lazy(() => import('./pages/ChainDetailPage'));
const RevenueAnalyticsPage = lazy(() => import('./pages/RevenueAnalyticsPage'));
const InvoicingPage = lazy(() => import('./pages/InvoicingPage'));
const TaxProfilesPage = lazy(() => import('./pages/TaxProfilesPage'));
const PlatformSettingsPage = lazy(() => import('./pages/PlatformSettingsPage'));
const SupportTicketsPage = lazy(() => import('./pages/SupportTicketsPage'));
const BroadcastPage = lazy(() => import('./pages/BroadcastPage'));
const AllUsersPage = lazy(() => import('./pages/AllUsersPage'));
const LeadsPage = lazy(() => import('./pages/LeadsPage'));
const PromoCodesPage = lazy(() => import('./pages/PromoCodesPage'));
const BillingPage = lazy(() => import('./pages/BillingPage'));
const FeatureAccessPage = lazy(() => import('./pages/FeatureAccessPage'));
import FeatureGate from './components/FeatureGate';
const TallySync = lazy(() => import('./pages/integrations/TallySync'));
const KitchenDisplayPage = lazy(() => import('./pages/KitchenDisplayPage'));
const PaymentsPage = lazy(() => import('./pages/PaymentsPage'));
const CreditNotesPage = lazy(() => import('./pages/CreditNotesPage'));
const SettlementsPage = lazy(() => import('./pages/SettlementsPage'));
const AggregatorReconciliationPage = lazy(() => import('./pages/AggregatorReconciliationPage'));
const DeliveryDispatchPage = lazy(() => import('./pages/DeliveryDispatchPage'));
const Channel86Board = lazy(() => import('./pages/Channel86Board'));
const ChannelAnalyticsPage = lazy(() => import('./pages/ChannelAnalyticsPage'));
const DiscountsPage = lazy(() => import('./pages/DiscountsPage'));
const SettingsPage = lazy(() => import('./pages/SettingsPage'));
const DevicesSecurityPage = lazy(() => import('./pages/DevicesSecurityPage'));
const IntegrationsPage = lazy(() => import('./pages/IntegrationsPage'));
const RunningOrdersPage = lazy(() => import('./pages/RunningOrdersPage'));
const AuditLogPage = lazy(() => import('./pages/AuditLogPage'));
const TableQROrdersPage = lazy(() => import('./pages/TableQROrdersPage'));
const ForgotPasswordPage = lazy(() => import('./pages/ForgotPasswordPage'));
const ResetPasswordPage = lazy(() => import('./pages/ResetPasswordPage'));
const QRCodesPage = lazy(() => import('./pages/QRCodesPage'));
const CustomerOrderPage = lazy(() => import('./pages/CustomerOrderPage'));
const PublicReservationPage = lazy(() => import('./pages/PublicReservationPage'));
import OnlineStatusBar from './components/OnlineStatusBar';
import hybridAPI from './api/offlineAPI';
import { subscribeConnectivity } from './lib/connectivity';
import SyncStatusIndicator from './components/SyncStatusIndicator';
const SetupWizard = lazy(() => import('./pages/SetupWizard'));
const WelcomePage = lazy(() => import('./pages/WelcomePage'));
const PlatformHealthPage = lazy(() => import('./pages/PlatformHealthPage'));
const ImpersonationLogPage = lazy(() => import('./pages/ImpersonationLogPage'));
const PlatformAuditLogPage = lazy(() => import('./pages/PlatformAuditLogPage'));
const PlatformStaffPage = lazy(() => import('./pages/PlatformStaffPage'));
const ErrorDashboardPage = lazy(() => import('./pages/ErrorDashboardPage'));
import { hasSAPermission } from './lib/platformRoles';
const SubscriptionPage = lazy(() => import('./pages/SubscriptionPage'));
const MenuAnalyticsPage = lazy(() => import('./pages/MenuAnalyticsPage'));
const LiveDashboardPage = lazy(() => import('./pages/LiveDashboardPage'));
const AdvancedReportsPage = lazy(() => import('./pages/AdvancedReportsPage'));
const ReservationsPage = lazy(() => import('./pages/ReservationsPage'));
const ChainHealthPage = lazy(() => import('./pages/ChainHealthPage'));
const OnboardingPage = lazy(() => import('./pages/OnboardingPage'));
const GSTCompliancePage = lazy(() => import('./pages/GSTCompliancePage'));
const GstReturnsPage = lazy(() => import('./pages/GstReturnsPage'));
const PrivacyPolicyPage = lazy(() => import('./pages/PrivacyPolicyPage'));
const XeroAnalyticsPage = lazy(() => import('./pages/XeroAnalyticsPage'));
const BusinessHealthPage = lazy(() => import('./pages/BusinessHealthPage'));
const AccountingPage = lazy(() => import('./pages/AccountingPage'));
const PayrollPage = lazy(() => import('./pages/PayrollPage'));
const FixedAssetsPage = lazy(() => import('./pages/FixedAssetsPage'));
const BudgetsPage = lazy(() => import('./pages/BudgetsPage'));
const CustomerInvoicesPage = lazy(() => import('./pages/CustomerInvoicesPage'));

/* ── 404 Page ───────────────────────────────────────────────────────────────── */
function NotFoundPage() {
  const location = useLocation();
  return (
    <div style={{
      minHeight: '100vh', display: 'flex', alignItems: 'center', justifyContent: 'center',
      background: '#f8fafc', fontFamily: 'Inter, -apple-system, sans-serif',
    }}>
      <div style={{ textAlign: 'center', maxWidth: 480, padding: 32 }}>
        <div style={{ fontSize: 72, fontWeight: 900, color: '#e2e8f0', marginBottom: 8 }}>404</div>
        <h1 style={{ fontSize: 22, fontWeight: 800, color: '#0f172a', marginBottom: 8 }}>
          Page Not Found
        </h1>
        <p style={{ fontSize: 14, color: '#64748b', marginBottom: 24 }}>
          The page <code style={{ background: '#f1f5f9', padding: '2px 6px', borderRadius: 4, fontSize: 12 }}>{location.pathname}</code> doesn't exist.
        </p>
        <button
          onClick={() => { window.location.hash = '#/'; }}
          style={{
            padding: '10px 24px', borderRadius: 10, fontSize: 14, fontWeight: 700,
            background: '#6366f1', color: '#fff', border: 'none', cursor: 'pointer',
          }}
        >
          Back to Dashboard
        </button>
      </div>
    </div>
  );
}

/* ── Role Guard ─────────────────────────────────────────────────────────────── */
function RoleGuard({ allowed, children }) {
  const { user } = useSelector((s) => s.auth);
  if (!user || !allowed.includes(user.role)) {
    return (
      <div style={{
        display: 'flex', alignItems: 'center', justifyContent: 'center',
        minHeight: 400, fontFamily: 'Inter, -apple-system, sans-serif',
      }}>
        <div style={{ textAlign: 'center', padding: 32 }}>
          <div style={{ fontSize: 48, marginBottom: 12 }}>🔒</div>
          <h2 style={{ fontSize: 20, fontWeight: 700, color: '#0f172a', marginBottom: 8 }}>Access Denied</h2>
          <p style={{ fontSize: 14, color: '#64748b' }}>
            You don't have permission to view this page. Required role: {allowed.join(' or ')}.
          </p>
        </div>
      </div>
    );
  }
  return children;
}

// Simple check for access
function ProtectedRoute({ children }) {
  const { isAuthenticated } = useSelector((s) => s.auth);
  return isAuthenticated ? children : <Navigate to="/welcome" replace />;
}

/* ── Permission Guard ──────────────────────────────────────────────────────────
   For SuperAdmin console pages that scoped staff must not reach. super_admin
   always passes; scoped staff need the given permission. (Backend re-enforces.) */
function PermissionGuard({ permission, children }) {
  const { user } = useSelector((s) => s.auth);
  if (!hasSAPermission(user, permission)) {
    return (
      <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'center', minHeight: 400, fontFamily: 'Inter, -apple-system, sans-serif' }}>
        <div style={{ textAlign: 'center', padding: 32 }}>
          <div style={{ fontSize: 48, marginBottom: 12 }}>🔒</div>
          <h2 style={{ fontSize: 20, fontWeight: 700, color: '#0f172a', marginBottom: 8 }}>Access Denied</h2>
          <p style={{ fontSize: 14, color: '#64748b' }}>You don't have permission to view this page.</p>
        </div>
      </div>
    );
  }
  return children;
}

// Logic: If I am the software owner, take me to my client list.
// If I am a client (restaurant), take me to my dashboard.
function HomeRedirect() {
  const { user } = useSelector((s) => s.auth);
  if (user?.role === 'super_admin') {
    // SA-001: the super-admin landing is the platform Analytics dashboard, NOT the
    // Restaurant-Chains list (that lives at /super-admin). Previously both routes
    // rendered SuperAdminPage, so the two sidebar tabs showed the identical screen.
    return <PlatformAnalyticsPage />;
  }
  // New restaurant owners who haven't completed onboarding
  const onboardingComplete =
    user?.head_office?.setup_completed === true ||
    localStorage.getItem('msrm_onboarding_complete') === 'true';
  if (!onboardingComplete && user?.role === 'owner') {
    return <Navigate to="/onboarding" replace />;
  }
  return <DashboardPage />;
}

export default function App() {
  const { isAuthenticated } = useSelector((s) => s.auth);
  const queryClient = useQueryClient();
  const [setupComplete, setSetupComplete] = useState(
    localStorage.getItem('msrm_setup_completed') === 'true'
  );

  // ── Refetch on reconnect ────────────────────────────────────────────────
  // When connectivity returns, refetch every query so Live Orders / KOTs /
  // tables reflect what happened while offline (root cause of "refresh not
  // working after reconnect"). The Electron HTTPS-probe does NOT drive
  // react-query's built-in refetchOnReconnect (that keys off navigator events),
  // so bridge the probe's connectivity-changed event here, and kick a cloud
  // sync so the local SQLite mirror catches up too. Web falls back to `online`.
  useEffect(() => {
    let wasOnline = null;
    const onReconnect = async () => {
      // Flush the localStorage queue (browser) / kick desktop sync, THEN
      // refetch so screens show server-acked state, not stale local rows.
      try { await hybridAPI.flushQueue(); } catch { /* stays queued; badge shows count */ }
      queryClient.invalidateQueries();
    };
    const unsub = subscribeConnectivity((s) => {
      if (s.online && wasOnline === false) onReconnect();
      wasOnline = s.online;
    });
    // Also flush once on load (queue may survive a restart while online).
    if (localStorage.getItem('accessToken')) onReconnect();
    return unsub;
  }, [queryClient]);

  // ── Xero OAuth2 callback interceptor ────────────────────────────────────
  // Xero redirects to the root URL with ?code=...&state=... in the query string.
  // Hash routing loses those params, so we stash them in sessionStorage and
  // navigate to #/au-integrations which reads them back.
  useEffect(() => {
    const search = window.location.search;
    if (!search) return;
    const params = new URLSearchParams(search);
    const code  = params.get('code');
    const state = params.get('state');
    // state format is "outletId:timestamp" (set in au-integrations.routes.js)
    if (code && state && state.includes(':')) {
      sessionStorage.setItem('xero_oauth_code',  code);
      sessionStorage.setItem('xero_oauth_state', state);
      // Clean the query string from the browser URL without a full reload
      window.history.replaceState({}, '', window.location.pathname);
      // Navigate into the app at the integrations page
      window.location.hash = '#/au-integrations';
    }
  }, []);

  const handleSetupComplete = async (config) => {
    if (window.electron) {
      await window.electron.invoke('set-config', 'outlet_id', config.outlet_id);
      await window.electron.invoke('set-config', 'printerIp', config.printer_ip);
      // Boot rehydration: Redux rehydrates the session from localStorage, but nothing
      // pushes that token to the Electron main process until the next explicit login.
      // Bridge the already-valid token now so getHeaders has it from the first sync
      // cycle. Guarded by window.electron?.setAuth — no-op on the browser path.
      const t = localStorage.getItem('accessToken');
      if (t && window.electron?.setAuth) window.electron.setAuth({ token: t, outletId: config.outlet_id });
    }
    localStorage.setItem('msrm_setup_completed', 'true');
    setSetupComplete(true);
  };

  return (
    <ErrorBoundary>
    <OnlineStatusBar />
    <SyncStatusIndicator />
    <Suspense fallback={<div role="status" aria-label="Loading page" style={{display:'flex',alignItems:'center',justifyContent:'center',minHeight:240}}><div className="w-8 h-8 rounded-full border-2 border-t-transparent animate-spin" /></div>}>
    <Routes>
      {typeof window !== 'undefined' && window.electron && !setupComplete && !isAuthenticated && (
        <Route path="*" element={<SetupWizard onComplete={handleSetupComplete} />} />
      )}
      <Route path="/welcome" element={<WelcomePage />} />
      <Route path="/login" element={<LoginPage />} />
      <Route path="/superadmin-login" element={<SuperAdminLoginPage />} />
      {/* Self-serve signup — 14-day trial (POST /api/auth/signup) */}
      <Route path="/signup" element={<SignupPage />} />
      <Route path="/forgot-password" element={<ForgotPasswordPage />} />
      <Route path="/reset-password" element={<ResetPasswordPage />} />

      {/* PUBLIC: Customer ordering page — accessed via QR code scan */}
      <Route path="/order" element={<CustomerOrderPage />} />

      {/* PUBLIC: Self-service table reservation — accessed via QR code / shared link */}
      <Route path="/reserve" element={<PublicReservationPage />} />

      <Route path="/" element={<ProtectedRoute><DashboardLayout /></ProtectedRoute>}>
        {/* The Home page acts as an intelligent traffic officer */}
        <Route index element={<HomeRedirect />} />
        <Route path="dashboard" element={<Navigate to="/" replace />} />
        <Route path="onboarding" element={<OnboardingPage />} />

        {/* Owner Dashboard Items (Hidden for Super Admin via Sidebar) */}
        <Route path="pos"             element={<FeatureGate feature="pos"><POSPage /></FeatureGate>} />
        <Route path="running-orders"  element={<FeatureGate feature="running_orders"><RunningOrdersPage /></FeatureGate>} />
        <Route path="orders"          element={<FeatureGate feature="orders"><OrdersPage /></FeatureGate>} />
        <Route path="menu"            element={<FeatureGate feature="menu"><MenuPage /></FeatureGate>} />
        <Route path="tables"          element={<FeatureGate feature="tables"><TablesPage /></FeatureGate>} />
        <Route path="customers"       element={<FeatureGate feature="customers"><CustomersPage /></FeatureGate>} />
        <Route path="staff"           element={<FeatureGate feature="staff"><StaffPage /></FeatureGate>} />
        <Route path="staff-management" element={<FeatureGate feature="staff"><StaffManagementPage /></FeatureGate>} />
        <Route path="reports"         element={<FeatureGate feature="reports"><ReportsPage /></FeatureGate>} />
        <Route path="inventory"       element={<FeatureGate feature="inventory"><InventoryPage /></FeatureGate>} />
        <Route path="purchase-orders" element={<FeatureGate feature="purchase_orders"><PurchaseOrderPage /></FeatureGate>} />
        <Route path="central-kitchen" element={<FeatureGate feature="central_kitchen"><CentralKitchenPage /></FeatureGate>} />
        <Route path="crm"             element={<FeatureGate feature="crm"><CRMPage /></FeatureGate>} />
        <Route path="ondc"            element={<FeatureGate feature="ondc"><ONDCPage /></FeatureGate>} />
        <Route path="pricing"         element={<FeatureGate feature="dynamic_pricing"><DynamicPricingPage /></FeatureGate>} />
        <Route path="festival"        element={<FeatureGate feature="festival_mode"><FestivalModePage /></FeatureGate>} />
        <Route path="fraud"           element={<FeatureGate feature="fraud"><FraudDetectionPage /></FeatureGate>} />
        <Route path="rostering"       element={<FeatureGate feature="rostering"><RosteringPage /></FeatureGate>} />
        <Route path="au-integrations" element={<FeatureGate feature="integrations"><AUIntegrationsPage /></FeatureGate>} />
        <Route path="aggregators"     element={<FeatureGate feature="aggregators"><AggregatorPage /></FeatureGate>} />
        <Route path="prep-analytics"  element={<FeatureGate feature="prep_analytics"><PrepTimeAnalyticsPage /></FeatureGate>} />
        <Route path="eod-report"      element={<FeatureGate feature="eod_report"><EODReportPage /></FeatureGate>} />
        <Route path="online-orders"   element={<FeatureGate feature="online_orders"><OnlineOrdersPage /></FeatureGate>} />
        <Route path="kitchen"         element={<FeatureGate feature="kitchen"><KitchenDisplayPage /></FeatureGate>} />
        <Route path="payments"        element={<FeatureGate feature="payments"><PaymentsPage /></FeatureGate>} />
        <Route path="credit-notes"    element={<FeatureGate feature="payments"><CreditNotesPage /></FeatureGate>} />
        <Route path="settlements"     element={<FeatureGate feature="payments"><SettlementsPage /></FeatureGate>} />
        <Route path="aggregator-reconciliation" element={<FeatureGate feature="payments"><AggregatorReconciliationPage /></FeatureGate>} />
        <Route path="delivery"        element={<FeatureGate feature="payments"><DeliveryDispatchPage /></FeatureGate>} />
        <Route path="86-board"        element={<FeatureGate feature="menu"><Channel86Board /></FeatureGate>} />
        <Route path="channel-analytics" element={<FeatureGate feature="reports"><ChannelAnalyticsPage /></FeatureGate>} />
        <Route path="discounts"       element={<FeatureGate feature="discounts"><DiscountsPage /></FeatureGate>} />
        <Route path="settings"        element={<SettingsPage />} />
        <Route path="integrations"    element={<FeatureGate feature="integrations"><IntegrationsPage /></FeatureGate>} />
        <Route path="integrations/tally" element={<FeatureGate feature="integrations"><TallySync /></FeatureGate>} />
        <Route path="audit-log"       element={<FeatureGate feature="audit_log"><AuditLogPage /></FeatureGate>} />
        <Route path="qr-codes"        element={<FeatureGate feature="qr_codes"><QRCodesPage /></FeatureGate>} />
        <Route path="qr-orders"       element={<FeatureGate feature="qr_orders"><TableQROrdersPage /></FeatureGate>} />
        <Route path="gst-compliance"  element={<ProtectedRoute><GSTCompliancePage /></ProtectedRoute>} />
        <Route path="gst-returns"     element={<ProtectedRoute><GstReturnsPage /></ProtectedRoute>} />
        <Route path="privacy-policy"  element={<ProtectedRoute><PrivacyPolicyPage /></ProtectedRoute>} />
        <Route path="devices"         element={<DevicesSecurityPage />} />

        {/* The "Super Root" — guarded by RoleGuard for super_admin only */}
        <Route path="super-admin" element={<RoleGuard allowed={['super_admin']}><SuperAdminPage /></RoleGuard>} />
        <Route path="billing" element={<RoleGuard allowed={['super_admin']}><BillingPage /></RoleGuard>} />
        <Route path="feature-access" element={<RoleGuard allowed={['super_admin']}><FeatureAccessPage /></RoleGuard>} />
        <Route path="announcements" element={<RoleGuard allowed={['super_admin']}><AnnouncementsPage /></RoleGuard>} />
        <Route path="chain/:id" element={<RoleGuard allowed={['super_admin']}><ChainDetailPage /></RoleGuard>} />
        <Route path="revenue-analytics" element={<RoleGuard allowed={['super_admin']}><RevenueAnalyticsPage /></RoleGuard>} />
        <Route path="invoicing" element={<RoleGuard allowed={['super_admin']}><InvoicingPage /></RoleGuard>} />
        <Route path="tax-profiles" element={<RoleGuard allowed={['super_admin']}><TaxProfilesPage /></RoleGuard>} />
        <Route path="platform-settings" element={<RoleGuard allowed={['super_admin']}><PlatformSettingsPage /></RoleGuard>} />
        <Route path="support-tickets" element={<RoleGuard allowed={['super_admin']}><SupportTicketsPage /></RoleGuard>} />
        <Route path="broadcasts" element={<RoleGuard allowed={['super_admin']}><BroadcastPage /></RoleGuard>} />
        <Route path="all-users" element={<RoleGuard allowed={['super_admin']}><AllUsersPage /></RoleGuard>} />
        <Route path="leads" element={<RoleGuard allowed={['super_admin', 'platform_admin', 'platform_support', 'platform_billing', 'platform_readonly']}><LeadsPage /></RoleGuard>} />
        <Route path="promo-codes" element={<RoleGuard allowed={['super_admin']}><PromoCodesPage /></RoleGuard>} />

        {/* P3 Routes */}
        <Route path="platform-health"    element={<RoleGuard allowed={['super_admin']}><PlatformHealthPage /></RoleGuard>} />
        <Route path="impersonation-log"  element={<RoleGuard allowed={['super_admin']}><ImpersonationLogPage /></RoleGuard>} />
        <Route path="platform-audit-log" element={<RoleGuard allowed={['super_admin']}><PlatformAuditLogPage /></RoleGuard>} />
        <Route path="error-dashboard" element={<RoleGuard allowed={['super_admin']}><PermissionGuard permission="sa.audit.view"><ErrorDashboardPage /></PermissionGuard></RoleGuard>} />
        <Route path="platform-staff" element={<RoleGuard allowed={['super_admin']}><PermissionGuard permission="sa.staff.manage"><PlatformStaffPage /></PermissionGuard></RoleGuard>} />
        <Route path="advanced-reports"   element={<AdvancedReportsPage />} />
        <Route path="xero-analytics"    element={<XeroAnalyticsPage />} />
        <Route path="business-health"   element={<BusinessHealthPage />} />
        <Route path="accounting"        element={<AccountingPage />} />
        <Route path="payroll"           element={<PayrollPage />} />
        <Route path="fixed-assets"      element={<FixedAssetsPage />} />
        <Route path="budgets"           element={<BudgetsPage />} />
        <Route path="customer-invoices" element={<CustomerInvoicesPage />} />
        <Route path="reservations"       element={<ReservationsPage />} />

        {/* Chain Health Score */}
        <Route path="chain-health"       element={<ChainHealthPage />} />

        {/* P4 Routes */}
        <Route path="subscription"       element={<SubscriptionPage />} />
        <Route path="settings/billing"   element={<SubscriptionPage />} />
        <Route path="menu-analytics"     element={<MenuAnalyticsPage />} />
        <Route path="support"            element={<SupportPage />} />
        <Route path="live"               element={<LiveDashboardPage />} />
      </Route>

      {/* 404 Catch All */}
      <Route path="*" element={<NotFoundPage />} />
    </Routes>
    </Suspense>
    </ErrorBoundary>
  );
}
