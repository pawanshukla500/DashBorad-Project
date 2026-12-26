/** Roles that can mutate data / open ops tools (legacy `user` maps to operator). */
export const OPS_ROLES = ['operator', 'admin'];

/** Roles that can export reports (analyst and above). */
export const EXPORT_ROLES = ['analyst', 'operator', 'admin'];

/**
 * Per-route filter contract — FilterBar only enables controls that apply.
 * marketplace: always shown when filtersShown
 * dates / groupBy / advanced: as listed
 */
export const ROUTE_FILTERS = {
  '/':                 { marketplace: true, dates: true, groupBy: false, advanced: true },
  '/sales':            { marketplace: true, dates: true, groupBy: true, advanced: true },
  '/returns':          { marketplace: true, dates: true, groupBy: true, advanced: true },
  '/return-tracking':  { marketplace: true, dates: false, groupBy: false, advanced: false },
  '/insights':         { marketplace: true, dates: true, groupBy: false, advanced: false },
  '/exceptions':       { marketplace: true, dates: false, groupBy: false, advanced: false },
  '/statement':        { marketplace: true, dates: false, groupBy: false, advanced: false },
  // Payment Check picks its marketplace from its own tabs (?mp=).
  '/payments':         { marketplace: false, dates: true, groupBy: false, advanced: false },
  '/outstanding-payments': { marketplace: true, dates: true, groupBy: false, advanced: false },
  '/unified-linkup':   { marketplace: true, dates: false, groupBy: false, advanced: false },
  '/profit-analysis':  { marketplace: true, dates: true, groupBy: false, advanced: true },
  '/cash-flow':        { marketplace: true, dates: false, groupBy: false, advanced: false },
  // Own marketplace/type/search filters; the global bar does not apply.
  '/marketplace-analysis': { marketplace: false, dates: false, groupBy: false, advanced: false },
  '/calculator':       { marketplace: false, dates: false, groupBy: false, advanced: false },
  '/upload':           { marketplace: false, dates: false, groupBy: false, advanced: false },
  '/rate-card-config': { marketplace: false, dates: false, groupBy: false, advanced: false },
  '/desktop-agent':    { marketplace: false, dates: false, groupBy: false, advanced: false },
  '/sor':              { marketplace: false, dates: true, groupBy: false, advanced: false },
  '/admin-center':     { marketplace: false, dates: false, groupBy: false, advanced: false },
  '/charges':          { marketplace: false, dates: false, groupBy: false, advanced: false },
  '/audit-log':        { marketplace: false, dates: false, groupBy: false, advanced: false },
  '/settings/amazon-fc': { marketplace: false, dates: false, groupBy: false, advanced: false },
  '/sop/data-upload': { marketplace: false, dates: false, groupBy: false, advanced: false },
};

export function filtersForPath(pathname, searchParams) {
  const exact = ROUTE_FILTERS[pathname];
  if (exact) {
    // Payment Check's Amazon tab has its own settlement-month picker and
    // ignores the global date range; showing the global dates there would
    // imply they filter a report they never reach.
    // Myntra's statement views cover the whole stored history; only its rate card check reads the dates.
    const mp = pathname === '/payments' ? searchParams?.get('mp') : null;
    if (mp === 'amazon' || (mp === 'myntra' && searchParams.get('sub') !== 'rate')) return { ...exact, dates: false };
    return exact;
  }
  const key = Object.keys(ROUTE_FILTERS).find(p => p !== '/' && pathname.startsWith(p));
  return ROUTE_FILTERS[key] || { marketplace: true, dates: true, groupBy: true, advanced: true };
}

export const WORKSPACES = [
  {
    key: 'overview',
    label: 'Control Center',
    description: 'Daily actions, alerts, and business health',
    job: 'Start with uploads, gaps, and payout health',
    path: '/',
    // The Exception Inbox has no tab of its own: the Dashboard's Needs attention card opens it.
    paths: ['/', '/exceptions'],
    tabs: [{ path: '/', label: 'Dashboard', end: true }],
  },
  {
    key: 'sales',
    label: 'Sales',
    description: 'What did I sell?',
    job: 'Orders and revenue by period',
    path: '/sales',
    paths: ['/sales'],
    tabs: [{ path: '/sales', label: 'Sales Analysis' }],
  },
  {
    key: 'returns',
    label: 'Returns',
    description: 'What came back?',
    job: 'Return analytics and warehouse tracking',
    path: '/returns',
    paths: ['/returns', '/insights', '/return-tracking'],
    tabs: [
      { path: '/returns', label: 'Returns Analysis' },
      { path: '/insights', label: 'Return Insights' },
      { path: '/return-tracking', label: 'Return Tracking', roles: OPS_ROLES },
    ],
  },
  {
    key: 'payouts',
    label: 'Reconciliation',
    description: 'What did I get paid and what was charged?',
    job: 'Sale → bank → fee reconciliation',
    path: '/payments',
    paths: ['/payments', '/outstanding-payments', '/statement', '/unified-linkup'],
    tabs: [
      { path: '/payments', label: 'Payment Check' },
      { path: '/outstanding-payments', label: 'Outstanding Payments' },
      { path: '/statement', label: 'Statements' },
      { path: '/unified-linkup', label: 'Order Linkup' },
    ],
  },
  {
    key: 'profitability',
    label: 'Analytics',
    description: 'Sales, margins, and cash analysis',
    job: 'Analyze profitability after reconciliation is complete',
    path: '/profit-analysis',
    paths: ['/profit-analysis', '/marketplace-analysis', '/cash-flow', '/calculator'],
    tabs: [
      { path: '/profit-analysis', label: 'Profit & Loss' },
      { path: '/marketplace-analysis', label: 'Marketplace Analysis' },
      { path: '/cash-flow', label: 'Cash Flow' },
      { path: '/calculator', label: 'Fee Calculator' },
    ],
  },
  {
    key: 'data',
    label: 'Data & Setup',
    description: 'Uploads, rate cards and the desktop agent',
    job: 'Keep marketplace data and charge rules correct',
    path: '/upload',
    roles: OPS_ROLES,
    paths: ['/upload', '/rate-card-config', '/desktop-agent'],
    tabs: [
      { path: '/upload', label: 'Uploads' },
      { path: '/rate-card-config', label: 'Rate Cards', roles: ['admin'] },
      { path: '/desktop-agent', label: 'Desktop Agent' },
    ],
  },
  {
    key: 'sop',
    label: 'SOP',
    description: 'Standard operating procedures',
    job: 'Step-by-step marketplace data upload SOPs',
    path: '/sop/data-upload',
    paths: ['/sop'],
    tabs: [
      { path: '/sop/data-upload', label: 'Data Upload SOP' },
    ],
  },
  {
    // SOR Level Payment Reconciliation — invoice grain, per-portal.
    // Independent workspace (not nested under Analytics) so reconciliation
    // rules, invoice parsers, and portal-specific UX can evolve without
    // coupling to order-level Profit Analysis invariants. analyst+ only;
    // viewers don't see it in the Sidebar and direct URL access redirects
    // to the Dashboard.
    key: 'sor',
    label: 'SOR Level Payment Reco',
    description: 'Invoice-level reconciliation across key portals',
    job: 'Match portal invoices against orders, returns, and settlements',
    path: '/sor',
    paths: ['/sor'],
    roles: EXPORT_ROLES,
    tabs: [
      { path: '/sor/myntra-jabong', label: 'Myntra Jabong India Private Limited' },
      { path: '/sor/zepto',         label: 'Zepto Limited' },
      { path: '/sor/reliance-ajio', label: 'Reliance Retail Ltd (AJIO)' },
      { path: '/sor/cocoblu',       label: 'Cocoblu Retails' },
    ],
  },
];

export const ADMIN_WORKSPACE = {
  key: 'admin',
  label: 'Administration',
  description: 'Users, marketplace accounts and financial settings',
  job: 'Users, accounts, charges, audit',
  path: '/admin-center',
  paths: ['/admin-center', '/charges', '/audit-log', '/settings/amazon-fc'],
  tabs: [
    { path: '/admin-center', label: 'Users & System' },
    { path: '/charges', label: 'Charges' },
    { path: '/settings/amazon-fc', label: 'Amazon FCs' },
    { path: '/audit-log', label: 'Audit History' },
  ],
};

function pathMatches(pathname, path) {
  return path === '/' ? pathname === '/' : pathname === path || pathname.startsWith(`${path}/`);
}

export function workspaceForPath(pathname, isAdmin = false) {
  const workspaces = isAdmin ? [...WORKSPACES, ADMIN_WORKSPACE] : WORKSPACES;
  return workspaces.find(workspace =>
    workspace.paths.some(path => pathMatches(pathname, path))
  ) || WORKSPACES[0];
}

export function canAccessWorkspace(workspace, role) {
  return !workspace.roles || workspace.roles.includes(role);
}

export function isWorkspaceActive(pathname, workspace) {
  return workspace.paths.some(path => pathMatches(pathname, path));
}

export function isTabActive(pathname, tab) {
  return [tab.path, ...(tab.aliases || [])].some(path => pathMatches(pathname, path));
}

export function canAccessTab(tab, role) {
  return !tab.roles || tab.roles.includes(role);
}
