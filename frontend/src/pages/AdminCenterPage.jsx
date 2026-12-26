import { useState, useEffect, useRef } from 'react';
import { 
  fetchUsers, 
  createUser, 
  updateUserRole, 
  deleteUser,
  fetchMarketplaceCredentialAccounts,
  updateMarketplaceAccount,
  saveMarketplaceAccount,
  revealMarketplacePassword,
  deactivateMarketplaceAccount
} from '../api/client';
import { Link, useSearchParams } from 'react-router-dom';
import { useAuth } from '../context/AuthContext';
import { ConfirmDialog } from '../components/Modal';
import { uploadHref } from '../utils/uploadLinks';
import { RATE_CARD_MARKETPLACES, rateCardConfigHref } from '../utils/rateCardLinks';

const ADMIN_TABS = ['user', 'marketplace', 'org', 'security'];
const MYNTRA_ACCOUNT_IDS = ['myntra_vb', 'myntra_ej'];
// Names the Add form refuses on any marketplace, so no new account looks protected.
const RESERVED_ACCOUNT_IDS = ['default', ...MYNTRA_ACCOUNT_IDS];
// Same rule as the API's isProtectedAccount: every marketplace keeps its default
// account, and Myntra uploads need VB and EJ active.
const isMyntraUploadAccount = a => a.marketplace === 'myntra' && MYNTRA_ACCOUNT_IDS.includes(a.account_id);
const isProtectedAccount = a => a.account_id === 'default' || isMyntraUploadAccount(a);
// Same limits as POST /api/marketplace-accounts (Rate Cards carries the id in its URL).
const MAX_ACCOUNT_ID_LENGTH = 128;
const CONTROL_CHARS = /\p{Cc}/u;
const DEACTIVATE_HELP = 'Hides the account from the Rate Cards account picker and the desktop RateCard Worker. Rate card rows, orders and stored credentials are kept; restore it from Deactivated accounts or add the same name again. A marketplace with no other active account, orders or invoices also leaves Outstanding Payments.';

// Default Marketplace Configurations with Brandfetch CDN official logos.
// uploadMarketplace / uploadAccount open that source on Data & Setup → Uploads
// (uploadHref returns null where Uploads has no importer, e.g. Shopify).
const DEFAULT_MARKETPLACE_CONFIGS = [
  {
    key: 'flipkart',
    marketplace: 'flipkart',
    account_id: 'default',
    label: 'Flipkart',
    portal_url: 'https://seller.flipkart.com/',
    logo_url: 'https://cdn.brandfetch.io/idWdImNSUt/w/128/h/128/fallback/lettermark/icon.webp?c=1ax1793177459816idZyD0yYjDWqQ88x6B',
    uploadMarketplace: 'flipkart',
  },
  {
    key: 'amazon',
    marketplace: 'amazon',
    account_id: 'default',
    label: 'Amazon IN',
    portal_url: 'https://sellercentral.amazon.in/',
    logo_url: 'https://cdn.brandfetch.io/idomDO5Jzv/w/128/h/128/fallback/lettermark/icon.webp?c=1ax1793177472711idZyD0yYjDdIjVoG73',
    uploadMarketplace: 'amazon',
  },
  {
    key: 'myntra_vb',
    marketplace: 'myntra',
    account_id: 'myntra_vb',
    label: 'Myntra (VB)',
    seller_id: '10708',
    portal_url: 'https://partners.myntra.com/',
    logo_url: 'https://cdn.brandfetch.io/idDW82Qwj2/w/128/h/128/fallback/lettermark/icon.webp?c=1ax1793177484037idZyD0yYjDtAenWdeL',
    uploadMarketplace: 'myntra',
    uploadAccount: 'myntra_vb',
  },
  {
    key: 'myntra_ej',
    marketplace: 'myntra',
    account_id: 'myntra_ej',
    label: 'Myntra (EJ)',
    seller_id: '45833',
    portal_url: 'https://partners.myntra.com/',
    logo_url: 'https://cdn.brandfetch.io/idDW82Qwj2/w/128/h/128/fallback/lettermark/icon.webp?c=1ax1793177484037idZyD0yYjDtAenWdeL',
    uploadMarketplace: 'myntra',
    uploadAccount: 'myntra_ej',
  },
  {
    key: 'ajio',
    marketplace: 'ajio',
    account_id: 'default',
    label: 'Reliance Retail (AJIO)',
    portal_url: 'https://supplier.ajio.com/',
    logo_url: 'https://cdn.brandfetch.io/idr5xgDFc2/w/128/h/128/fallback/lettermark/icon.webp?c=1ax1793177490710idZyD0yYjDeHmQHVu1',
    uploadMarketplace: 'ajio',
  },
  {
    key: 'meesho',
    marketplace: 'meesho',
    account_id: 'default',
    label: 'Meesho',
    portal_url: 'https://supplier.meesho.com/',
    logo_url: 'https://cdn.brandfetch.io/idyeTDctmi/w/128/h/128/fallback/lettermark/icon.webp?c=1ax1793177498057idZyD0yYjDdWnJrl50',
    uploadMarketplace: 'meesho',
  },
  {
    key: 'cocoblu',
    marketplace: 'cocoblu',
    account_id: 'default',
    label: 'Cocoblu Retails',
    portal_url: 'https://cocoblu.biz/',
    logo_url: 'https://cdn.brandfetch.io/iduQ6iAglk/w/128/h/128/fallback/lettermark/icon.webp?c=1ax1793177520125idZyD0yYjDnFplzDd_',
    // Cocoblu files and its Last upload KPI live in the SOR workspace.
    sorUploads: '/sor/cocoblu',
  },
  {
    key: 'shopify',
    marketplace: 'shopify',
    account_id: 'default',
    label: 'Shopify',
    portal_url: 'https://admin.shopify.com/',
    logo_url: 'https://cdn.brandfetch.io/idAgPm7IvG/w/128/h/128/fallback/lettermark/icon.webp?c=1ax1793177511905idZyD0yYjDkUgFPWU1',
    uploadMarketplace: 'shopify',
  },
];

const marketplaceLabel = id =>
  RATE_CARD_MARKETPLACES.find(m => m.id === id)?.label
  || DEFAULT_MARKETPLACE_CONFIGS.find(c => c.marketplace === id)?.label
  || id;

export default function AdminCenterPage() {
  const { user: currentUser, changePassword } = useAuth();
  const [users, setUsers] = useState([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [success, setSuccess] = useState('');

  // Form states
  const [newUsername, setNewUsername] = useState('');
  const [newEmail, setNewEmail] = useState('');
  const [newPassword, setNewPassword] = useState('');
  const [newRole, setNewRole] = useState('viewer');
  const [createLoading, setCreateLoading] = useState(false);

  // Self password change state
  const [selfNewPassword, setSelfNewPassword] = useState('');
  const [passwordLoading, setPasswordLoading] = useState(false);

  // The tab lives in the URL (?tab=), so links such as Rate Cards' "Manage
  // accounts" open the right one and reload keeps it.
  const [searchParams, setSearchParams] = useSearchParams();
  const tabParam = searchParams.get('tab');
  const activeTab = ADMIN_TABS.includes(tabParam) ? tabParam : 'marketplace';
  const [showInviteModal, setShowInviteModal] = useState(false);
  const [emailNotifs, setEmailNotifs] = useState(true);
  const [twoFactor, setTwoFactor] = useState(true);
  const [weeklyReports, setWeeklyReports] = useState(false);

  // Marketplace accounts & credentials state
  const [marketplaceAccounts, setMarketplaceAccounts] = useState([]);
  const [accountsLoading, setAccountsLoading] = useState(false);
  const [selectedAccount, setSelectedAccount] = useState(null);
  const [editModalOpen, setEditModalOpen] = useState(false);
  const [modalLoginId, setModalLoginId] = useState('');
  const [modalPassword, setModalPassword] = useState('');
  const [modalSellerId, setModalSellerId] = useState('');
  const [modalDisplayName, setModalDisplayName] = useState('');
  const [modalPortalUrl, setModalPortalUrl] = useState('');
  const [showPassword, setShowPassword] = useState(false);
  const [revealingPassword, setRevealingPassword] = useState(false);
  const [savingAccount, setSavingAccount] = useState(false);

  // Add / deactivate / restore accounts (the single seller-account registry)
  const [addOpen, setAddOpen] = useState(false);
  const [addMarketplace, setAddMarketplace] = useState(() => searchParams.get('marketplace') || '');
  const [addName, setAddName] = useState('');
  const [addError, setAddError] = useState('');
  const [adding, setAdding] = useState(false);
  const [deactivating, setDeactivating] = useState(null);
  const [deactivateBusy, setDeactivateBusy] = useState(false);
  const [showInactive, setShowInactive] = useState(false);
  const [restoringId, setRestoringId] = useState(null);
  const addButtonRef = useRef(null);
  const accountsHeadingRef = useRef(null);
  const [focusAccountsHeading, setFocusAccountsHeading] = useState(false);

  useEffect(() => {
    loadUsers();
    loadMarketplaceAccounts();
  }, []);

  // Deactivate / Restore remove the button that was used, so focus moves to the
  // section heading; as an effect it runs after the confirm dialog's own restore.
  useEffect(() => {
    if (!focusAccountsHeading) return;
    accountsHeadingRef.current?.focus();
    setFocusAccountsHeading(false);
  }, [focusAccountsHeading]);

  const loadMarketplaceAccounts = async () => {
    setAccountsLoading(true);
    try {
      // One read for the cards and the Deactivated accounts list.
      const res = await fetchMarketplaceCredentialAccounts({ includeInactive: true });
      if (res?.accounts) {
        setMarketplaceAccounts(res.accounts);
      }
    } catch (err) {
      console.error('Failed to load marketplace accounts:', err);
    } finally {
      setAccountsLoading(false);
    }
  };

  // Cards show what the plain GET lists (active rows plus Myntra VB / EJ);
  // deactivated rows the API can restore go to their own list (Myntra takes
  // no accounts besides VB / EJ).
  const listedAccounts = marketplaceAccounts.filter(a => a.is_active || isMyntraUploadAccount(a));
  const inactiveAccounts = marketplaceAccounts.filter(a => !a.is_active
    && !isProtectedAccount(a) && !a.marketplace.startsWith('myntra'));
  const accountCards = [
    ...DEFAULT_MARKETPLACE_CONFIGS.map(def => {
      const live = listedAccounts.find(a => a.marketplace === def.marketplace && a.account_id === def.account_id);
      return {
        ...def,
        ...(live || {}),
        display_name: live?.display_name || def.label,
        seller_id: live?.seller_id || def.seller_id || '',
        portal_url: live?.portal_url || def.portal_url,
        logo_url: live?.logo_url || def.logo_url,
        uploadsTo: def.sorUploads || uploadHref(def.uploadMarketplace, def.uploadAccount),
        uploadsLabel: def.sorUploads ? 'SOR uploads' : 'Uploads',
      };
    }),
    // Any other active account (a second Flipkart brand, JioMart, …) gets its own card.
    ...listedAccounts
      .filter(a => a.is_active && !DEFAULT_MARKETPLACE_CONFIGS.some(def => def.marketplace === a.marketplace && def.account_id === a.account_id))
      .map(a => ({ ...a, key: `account-${a.id}`, isExtra: true })),
  ];
  // Myntra is excluded: it has exactly the VB and EJ accounts, which already have cards.
  // Shopsy is excluded: it is a selling framework of the Flipkart accounts.
  const addMarketplaceOptions = [...new Set([
    ...RATE_CARD_MARKETPLACES.map(m => m.id),
    ...DEFAULT_MARKETPLACE_CONFIGS.map(c => c.marketplace),
    ...marketplaceAccounts.map(a => a.marketplace),
  ])].filter(id => !id.startsWith('myntra') && id !== 'shopsy');
  const selectedAddMarketplace = addMarketplaceOptions.includes(addMarketplace) ? addMarketplace : addMarketplaceOptions[0];

  // The form unmounts on close; hand focus back to the button that opened it.
  const closeAddForm = () => {
    setAddOpen(false);
    setAddError('');
    addButtonRef.current?.focus();
  };

  const handleAddAccount = async (e) => {
    e.preventDefault();
    const name = addName.trim();
    const marketplace = selectedAddMarketplace;
    let problem = '';
    if (!name) problem = 'Enter an account name.';
    else if (name.length > MAX_ACCOUNT_ID_LENGTH) problem = `Account name must be ${MAX_ACCOUNT_ID_LENGTH} characters or fewer.`;
    else if (CONTROL_CHARS.test(name)) problem = 'Account name must not contain control characters.';
    else if (RESERVED_ACCOUNT_IDS.includes(name.toLowerCase())) problem = `"${name}" is a reserved account name. Choose another.`;
    else if (listedAccounts.some(a => a.is_active && a.marketplace === marketplace && a.account_id === name)) {
      problem = `${marketplaceLabel(marketplace)} already has an active account named "${name}".`;
    }
    if (problem) {
      setAddError(problem);
      return;
    }
    setAdding(true);
    setAddError('');
    setError('');
    setSuccess('');
    try {
      await saveMarketplaceAccount({ marketplace, account_id: name, display_name: name });
      setSuccess(`Account "${name}" added to ${marketplaceLabel(marketplace)}.`);
      closeAddForm();
      setAddName('');
      await loadMarketplaceAccounts();
    } catch (err) {
      setAddError(err?.response?.data?.error || err.message || 'Failed to add account');
    } finally {
      setAdding(false);
    }
  };

  const handleDeactivate = async () => {
    const acc = deactivating;
    if (!acc) return;
    setDeactivateBusy(true);
    setError('');
    setSuccess('');
    try {
      await deactivateMarketplaceAccount(acc.id);
      setSuccess(`${acc.display_name} deactivated.`);
      await loadMarketplaceAccounts();
      setFocusAccountsHeading(true);
    } catch (err) {
      setError(err?.response?.data?.error || err.message || 'Failed to deactivate account');
    } finally {
      setDeactivateBusy(false);
      setDeactivating(null);
    }
  };

  const handleRestore = async (acc) => {
    setRestoringId(acc.id);
    setError('');
    setSuccess('');
    try {
      await saveMarketplaceAccount({ marketplace: acc.marketplace, account_id: acc.account_id, display_name: acc.display_name });
      setSuccess(`${acc.display_name} restored.`);
      await loadMarketplaceAccounts();
      setFocusAccountsHeading(true);
    } catch (err) {
      setError(err?.response?.data?.error || err.message || 'Failed to restore account');
    } finally {
      setRestoringId(null);
    }
  };

  const handleOpenAccountModal = (acc) => {
    setSelectedAccount(acc);
    setModalDisplayName(acc.display_name || acc.label || '');
    setModalLoginId(acc.login_id || '');
    setModalPassword('');
    setModalSellerId(acc.seller_id || '');
    setModalPortalUrl(acc.portal_url || '');
    setShowPassword(false);
    setEditModalOpen(true);
  };

  const handleToggleRevealPassword = async () => {
    if (showPassword) {
      setShowPassword(false);
      return;
    }
    if (selectedAccount?.id && !modalPassword && selectedAccount.has_password) {
      setRevealingPassword(true);
      setError('');
      try {
        const res = await revealMarketplacePassword(selectedAccount.id);
        if (res?.password) {
          setModalPassword(res.password);
          setShowPassword(true);
        } else {
          setError('Failed to retrieve decrypted credential.');
        }
      } catch (err) {
        console.error('Failed to reveal password:', err);
        setError('Failed to decrypt credential. Please ensure you have operator/admin privileges.');
      } finally {
        setRevealingPassword(false);
      }
    } else {
      setShowPassword(true);
    }
  };

  const handleSaveAccount = async (e) => {
    e.preventDefault();
    if (!selectedAccount) return;
    setSavingAccount(true);
    setError('');
    setSuccess('');
    try {
      const payload = {
        marketplace: selectedAccount.marketplace,
        account_id: selectedAccount.account_id,
        display_name: modalDisplayName.trim(),
        seller_id: modalSellerId,
        login_id: modalLoginId,
        portal_url: modalPortalUrl,
      };
      if (modalPassword !== '') {
        payload.password = modalPassword;
      }
      if (selectedAccount.id) {
        await updateMarketplaceAccount(selectedAccount.id, payload);
      } else {
        await saveMarketplaceAccount(payload);
      }
      setSuccess(`Marketplace credentials for ${modalDisplayName} updated successfully!`);
      setEditModalOpen(false);
      await loadMarketplaceAccounts();
    } catch (err) {
      setError(err?.response?.data?.error || err.message || 'Failed to update credentials');
    } finally {
      setSavingAccount(false);
    }
  };

  const loadUsers = async () => {
    setLoading(true);
    setError('');
    try {
      const data = await fetchUsers();
      setUsers(data);
    } catch (err) {
      setError(err?.response?.data?.error || err.message || 'Failed to fetch users');
    } finally {
      setLoading(false);
    }
  };

  const handleCreateUser = async (e) => {
    e.preventDefault();
    if (!newUsername || !newEmail || !newPassword || !newRole) {
      setError('Please fill in all required fields');
      return;
    }

    setCreateLoading(true);
    setError('');
    setSuccess('');

    try {
      await createUser({
        username: newUsername,
        email: newEmail,
        password: newPassword,
        role: newRole,
      });

      setSuccess(`User "${newUsername}" created successfully!`);
      setNewUsername('');
      setNewEmail('');
      setNewPassword('');
      setNewRole('viewer');
      setShowInviteModal(false);
      loadUsers(); // Reload table
    } catch (err) {
      setError(err?.response?.data?.error || err.message || 'Failed to create user');
    } finally {
      setCreateLoading(false);
    }
  };

  const handleRoleChange = async (targetUser, role) => {
    if (targetUser.firebase_uid && targetUser.firebase_uid === currentUser.firebase_uid) {
      setError('You cannot modify your own administrator role.');
      return;
    }

    setError('');
    setSuccess('');
    try {
      await updateUserRole(targetUser.id, role);
      setSuccess(`Updated role for ${targetUser.username} to ${role}`);
      loadUsers();
    } catch (err) {
      setError(err?.response?.data?.error || err.message || 'Failed to update user role');
    }
  };

  const handleDeleteUser = async (targetUser) => {
    if (targetUser.firebase_uid && targetUser.firebase_uid === currentUser.firebase_uid) {
      setError('You cannot delete your own account.');
      return;
    }

    if (!window.confirm(`Are you sure you want to permanently delete user "${targetUser.username}"?`)) {
      return;
    }

    setError('');
    setSuccess('');

    try {
      await deleteUser(targetUser.id);
      setSuccess(`User "${targetUser.username}" has been deleted.`);
      loadUsers();
    } catch (err) {
      setError(err?.response?.data?.error || err.message || 'Failed to delete user');
    }
  };

  const handleSelfPasswordChange = async (e) => {
    e.preventDefault();
    if (!selfNewPassword || selfNewPassword.length < 6) {
      setError('Password must be at least 6 characters long');
      return;
    }

    setPasswordLoading(true);
    setError('');
    setSuccess('');

    try {
      await changePassword(selfNewPassword);
      setSuccess('Your Firebase password has been successfully updated.');
      setSelfNewPassword('');
    } catch (err) {
      setError(err?.response?.data?.error || err.message || 'Failed to update password');
    } finally {
      setPasswordLoading(false);
    }
  };

  const TabButton = ({ id, label }) => {
    const active = activeTab === id;
    return (
      <button
        onClick={() => setSearchParams({ tab: id }, { replace: true })}
        className={`pb-3 border-b-2 font-sans font-medium shrink-0 transition-colors ${
          active ? 'border-primary text-primary' : 'border-transparent text-secondary hover:text-ink'
        }`}
      >
        {label}
      </button>
    );
  };

  return (
    <div className="max-w-6xl mx-auto space-y-6 animate-fade-in p-4 sm:p-6 lg:p-8 relative">
      {/* Page Header */}
      <div>
        <h1 className="font-display text-headline-lg font-semibold text-ink mb-1">Admin Settings</h1>
        <p className="font-sans text-body-md text-secondary">Manage users, organization profiles, and marketplace connections.</p>
      </div>

      {/* Tabs */}
      <div className="flex border-b border-border mb-8 gap-8 overflow-x-auto hide-scrollbar">
        <TabButton id="user" label="User management" />
        <TabButton id="marketplace" label="Marketplace accounts" />
        <TabButton id="org" label="Organization profile" />
        <TabButton id="security" label="Security & audit" />
      </div>

      {/* Notifications */}
      {error && (
        <div role="alert" className="flex gap-2.5 items-start bg-danger/10 border border-danger/20 text-danger text-sm rounded-xl p-4 mb-4">
          <span className="material-symbols-outlined shrink-0" aria-hidden="true">error</span>
          <div>{error}</div>
        </div>
      )}
      {success && (
        <div role="status" className="flex gap-2.5 items-start bg-primary-fixed/20 border border-primary-fixed/40 text-primary font-medium text-sm rounded-xl p-4 mb-4">
          <span className="material-symbols-outlined shrink-0" aria-hidden="true">check_circle</span>
          <div>{success}</div>
        </div>
      )}

      {/* TAB: USER MANAGEMENT */}
      {activeTab === 'user' && (
        <section className="bg-surface border border-border rounded-xl shadow-sm overflow-hidden mb-8">
          <div className="p-6 flex flex-col sm:flex-row sm:items-center justify-between gap-4">
            <div>
              <h2 className="font-display text-headline-md text-ink">Team members</h2>
              <p className="font-sans text-body-sm text-secondary mt-1">Manage who has access to your organization.</p>
            </div>
            <button 
              onClick={() => setShowInviteModal(true)}
              className="bg-primary hover:bg-indigo-dark text-on-primary font-sans text-label-md py-2.5 px-4 rounded-DEFAULT transition-colors shadow-sm flex items-center gap-2 shrink-0"
            >
              <span className="material-symbols-outlined text-sm">add</span>
              Invite user
            </button>
          </div>

          <div className="overflow-x-auto">
            <table className="w-full text-left border-collapse">
              <thead>
                <tr className="border-y border-border bg-surface-container-lowest text-[12px] text-secondary [&>th]:font-medium">
                  <th className="px-6 py-4">Name</th>
                  <th className="px-6 py-4">Email</th>
                  <th className="px-6 py-4">Role</th>
                  <th className="px-6 py-4">Status</th>
                  <th className="px-6 py-4 text-right">Added</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-border text-sm">
                {users.length > 0 ? users.map((u) => {
                  const isMe = Boolean(u.firebase_uid && u.firebase_uid === currentUser?.firebase_uid);
                  return (
                    <tr key={u.id} className="hover:bg-surface-container-lowest transition-colors">
                      <td className="px-6 py-4 flex items-center gap-3">
                        <div className="w-8 h-8 rounded-full bg-primary-container text-on-primary-container flex items-center justify-center font-medium text-xs">
                          {u.username?.charAt(0).toUpperCase()}
                        </div>
                        <span className="font-medium text-ink">
                          {u.username} {isMe && <span className="ml-1 text-2xs text-secondary font-normal">(You)</span>}
                        </span>
                      </td>
                      <td className="px-6 py-4 text-secondary">{u.email}</td>
                      <td className="px-6 py-4">
                        <select
                          value={u.role === 'user' ? 'operator' : u.role}
                          onChange={event => handleRoleChange(u, event.target.value)}
                          disabled={isMe}
                          className="rounded border border-border bg-transparent px-2 py-1 text-sm font-medium text-ink focus:outline-none focus:border-primary disabled:opacity-50"
                        >
                          <option value="viewer">Viewer</option>
                          <option value="analyst">Analyst</option>
                          <option value="operator">Operator</option>
                          <option value="admin">Owner</option>
                        </select>
                      </td>
                      <td className="px-6 py-4">
                        {/* Only what the directory records: a Firebase login is linked or not.
                            Every row used to say "Active" and "Today"/"Yesterday". */}
                        {u.firebase_uid ? (
                          <span className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-full text-xs font-medium bg-emerald-50 text-emerald-700 border border-emerald-200">
                            <span className="material-symbols-outlined text-[14px]">check_circle</span> Login linked
                          </span>
                        ) : (
                          <span className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-full text-xs font-medium bg-surface-container-low text-secondary border border-border">
                            Not signed in yet
                          </span>
                        )}
                      </td>
                      <td className="px-6 py-4 text-right text-secondary tabular-nums">
                        {u.created_at ? new Date(u.created_at).toLocaleDateString('en-IN', { day: '2-digit', month: 'short', year: 'numeric' }) : '—'}
                      </td>
                    </tr>
                  );
                }) : (
                  <tr>
                    <td colSpan="5" className="px-6 py-12 text-center text-secondary">
                      {loading ? 'Loading team members...' : 'No team members found.'}
                    </td>
                  </tr>
                )}
              </tbody>
            </table>
          </div>
        </section>
      )}

      {/* TAB: MARKETPLACE CONNECTIONS & CREDENTIALS */}
      {activeTab === 'marketplace' && (
        <section className="mb-8 space-y-6">
          <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-4">
            <div>
              <h2 ref={accountsHeadingRef} tabIndex={-1} className="font-display text-headline-md text-ink mb-1">
                Marketplace accounts &amp; credentials
              </h2>
              <p className="text-body-sm text-secondary">
                The one list of seller accounts: the Rate Cards account picker and the desktop RateCard Worker read it, and Outstanding Payments lists its marketplaces. Configure official seller portals, merchant IDs, and encrypted credentials (AES-256-GCM) for automated scrapers, rate cards, and financial reconciliations.
              </p>
            </div>
            <div className="flex gap-2 self-start sm:self-auto shrink-0">
              <button
                ref={addButtonRef}
                type="button"
                onClick={() => {
                  if (addOpen) closeAddForm();
                  else { setAddOpen(true); setAddError(''); }
                }}
                aria-expanded={addOpen}
                aria-controls={addOpen ? 'add-account-form' : undefined}
                className="px-3.5 py-2 bg-primary hover:bg-indigo-dark text-on-primary rounded-lg text-xs font-medium flex items-center gap-1.5 shadow-xs transition-colors"
              >
                <span className="material-symbols-outlined text-sm" aria-hidden="true">add</span>
                Add account
              </button>
              <button
                onClick={() => loadMarketplaceAccounts()}
                disabled={accountsLoading}
                className="px-3.5 py-2 border border-border bg-surface hover:bg-surface-container rounded-lg text-xs font-medium text-secondary hover:text-ink flex items-center gap-1.5 transition-colors"
              >
                <span className={`material-symbols-outlined text-sm ${accountsLoading ? 'animate-spin' : ''}`}>refresh</span>
                {accountsLoading ? 'Refreshing...' : 'Refresh accounts'}
              </button>
            </div>
          </div>

          {addOpen && (
            <form
              id="add-account-form"
              onSubmit={handleAddAccount}
              aria-label="Add marketplace account"
              className="bg-surface border border-border rounded-xl p-4 shadow-sm flex flex-col sm:flex-row sm:flex-wrap sm:items-end gap-3"
            >
              <div>
                <label htmlFor="add-account-marketplace" className="block text-xs font-medium text-secondary mb-1.5">
                  Marketplace
                </label>
                <select
                  id="add-account-marketplace"
                  value={selectedAddMarketplace}
                  onChange={(e) => setAddMarketplace(e.target.value)}
                  className="w-full sm:w-48 px-3 py-2 bg-surface-container-low border border-border rounded-xl text-ink focus:outline-none focus:border-primary text-sm"
                >
                  {addMarketplaceOptions.map(id => (
                    <option key={id} value={id}>{marketplaceLabel(id)}</option>
                  ))}
                </select>
              </div>
              <div className="flex-1 min-w-[12rem]">
                <label htmlFor="add-account-name" className="block text-xs font-medium text-secondary mb-1.5">
                  Account name
                </label>
                <input
                  id="add-account-name"
                  type="text"
                  value={addName}
                  onChange={(e) => setAddName(e.target.value)}
                  autoFocus
                  aria-required="true"
                  aria-invalid={addError ? 'true' : undefined}
                  aria-describedby="add-account-hint"
                  placeholder="e.g. VB Outlet"
                  className="w-full px-3.5 py-2 bg-surface-container-low border border-border rounded-xl text-ink focus:outline-none focus:border-primary text-sm"
                />
              </div>
              <div className="flex gap-2">
                <button
                  type="submit"
                  disabled={adding}
                  className="py-2 px-4 bg-primary hover:bg-indigo-dark disabled:opacity-50 text-on-primary rounded-xl font-medium text-sm transition-colors"
                >
                  {adding ? 'Adding...' : 'Add'}
                </button>
                <button
                  type="button"
                  onClick={closeAddForm}
                  className="py-2 px-4 border border-border hover:bg-surface-container text-secondary rounded-xl font-medium text-sm transition-colors"
                >
                  Cancel
                </button>
              </div>
              <p id="add-account-hint" className="text-2xs text-secondary sm:basis-full">
                The name is also the account key Rate Cards uses; at most {MAX_ACCOUNT_ID_LENGTH} characters.
              </p>
              {addError && (
                <p role="alert" className="text-xs text-danger sm:basis-full">{addError}</p>
              )}
            </form>
          )}

          {/* Core Invariant Banner */}
          <div className="bg-primary-container/40 border border-primary/20 rounded-xl p-4 flex items-start gap-3">
            <span className="material-symbols-outlined text-primary text-xl mt-0.5">verified_user</span>
            <div className="text-xs space-y-1">
              <p className="font-medium text-ink">
                Accounting & channel separation standards:
              </p>
              <p className="text-secondary">
                • <strong className="font-medium text-ink">Myntra VB (Seller ID 10708)</strong> and <strong className="font-medium text-ink">Myntra EJ (Seller ID 45833)</strong> operate as completely segregated financial ledgers. Mismatched uploads are rejected automatically.
              </p>
              <p className="text-secondary">
                • Passwords are stored in PostgreSQL using <strong className="font-medium text-ink">AES-256-GCM authenticated encryption</strong> with unique initialization vectors (IVs). Plaintext credentials are never logged or exposed.
              </p>
            </div>
          </div>

          {/* Cards Grid */}
          <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-4">
            {accountCards.map(card => {
              const isConfigured = Boolean(card.login_id && card.has_password);
              const { uploadsTo, uploadsLabel } = card;
              const rateCardTo = rateCardConfigHref(card.marketplace, card.account_id);
              const canDeactivate = Boolean(card.id) && !isProtectedAccount(card);

              return (
                <div
                  key={card.key}
                  className="bg-surface border border-border rounded-xl p-5 shadow-sm hover:shadow-md transition-shadow flex flex-col justify-between"
                >
                  <div>
                    {/* Header: Logo + Status Badge */}
                    <div className="flex justify-between items-start mb-3">
                      <div className="w-12 h-12 rounded-xl bg-surface border border-border flex items-center justify-center p-2 shadow-xs">
                        {card.logo_url ? (
                          <>
                            <img
                              src={card.logo_url}
                              alt={card.display_name}
                              className="w-full h-full object-contain"
                              onError={(e) => {
                                e.target.onerror = null;
                                e.target.style.display = 'none';
                                e.target.nextSibling.style.display = 'block';
                              }}
                            />
                            <span className="material-symbols-outlined text-outline hidden text-2xl" aria-hidden="true">storefront</span>
                          </>
                        ) : (
                          <span className="material-symbols-outlined text-outline text-2xl" aria-hidden="true">storefront</span>
                        )}
                      </div>
                      <div className="flex flex-col items-end gap-1">
                        {isConfigured ? (
                          <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full bg-emerald-50 text-emerald-700 border border-emerald-200 text-2xs font-medium">
                            <span className="material-symbols-outlined text-[12px]">lock</span> Configured
                          </span>
                        ) : (
                          <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full bg-amber-50 text-amber-700 border border-amber-200 text-2xs font-medium">
                            <span className="material-symbols-outlined text-[12px]">key</span> Setup needed
                          </span>
                        )}
                      </div>
                    </div>

                    {/* Title & Seller ID */}
                    <div className="mb-3">
                      <h3 className="font-semibold text-ink text-base flex items-center gap-1.5">
                        {card.display_name}
                      </h3>
                      {card.isExtra && (
                        <p className="text-2xs text-secondary mt-1">
                          {marketplaceLabel(card.marketplace)} · Account key: <span className="font-mono text-ink break-all">{card.account_id}</span>
                        </p>
                      )}
                      {card.seller_id ? (
                        <div className="inline-flex items-center gap-1 mt-1 px-2 py-0.5 rounded-md bg-surface-container-low border border-border text-2xs font-mono text-secondary">
                          <span className="text-secondary text-2xs font-sans">Seller ID:</span>
                          <span className="font-medium text-ink">{card.seller_id}</span>
                        </div>
                      ) : (
                        <p className="text-2xs text-secondary mt-1 italic">Seller ID: Not configured</p>
                      )}
                    </div>

                    {/* Credential summary box */}
                    <div className="bg-surface-container-lowest border border-border/80 rounded-lg p-2.5 space-y-1.5 mb-4 text-xs font-sans">
                      <div className="flex justify-between items-center">
                        <span className="text-secondary text-2xs">Login ID:</span>
                        <span className="font-mono text-ink text-2xs truncate max-w-[130px]">
                          {card.login_id || <span className="text-secondary italic">Empty</span>}
                        </span>
                      </div>
                      <div className="flex justify-between items-center">
                        <span className="text-secondary text-2xs">Password:</span>
                        <span className="font-mono text-ink text-2xs">
                          {card.has_password ? '••••••••' : <span className="text-secondary italic">Not set</span>}
                        </span>
                      </div>
                    </div>
                  </div>

                  {/* Action Buttons */}
                  <div className="space-y-2 mt-auto pt-2 border-t border-border">
                    <button
                      onClick={() => handleOpenAccountModal(card)}
                      className="w-full py-2 bg-primary hover:bg-indigo-dark text-on-primary rounded-lg font-medium text-xs flex items-center justify-center gap-1.5 shadow-xs transition-colors"
                    >
                      <span className="material-symbols-outlined text-sm">tune</span>
                      Configure credentials
                    </button>
                    <div className="flex flex-wrap gap-2">
                      {card.portal_url && (
                        <a
                          href={card.portal_url}
                          target="_blank"
                          rel="noreferrer"
                          className="flex-1 py-1.5 border border-border rounded-lg text-xs font-medium text-secondary hover:text-ink hover:bg-surface-container text-center transition-colors flex items-center justify-center gap-1"
                        >
                          <span className="material-symbols-outlined text-xs">open_in_new</span>
                          Portal
                        </a>
                      )}
                      {uploadsTo && (
                        <Link
                          to={uploadsTo}
                          aria-label={`${uploadsLabel} for ${card.display_name}`}
                          className="flex-1 py-1.5 border border-border rounded-lg text-xs font-medium text-secondary hover:text-ink hover:bg-surface-container text-center transition-colors flex items-center justify-center gap-1"
                        >
                          <span className="material-symbols-outlined text-xs" aria-hidden="true">upload</span>
                          {uploadsLabel}
                        </Link>
                      )}
                      {rateCardTo && (
                        <Link
                          to={rateCardTo}
                          aria-label={`Rate card for ${card.display_name}`}
                          className="flex-1 py-1.5 border border-border rounded-lg text-xs font-medium text-secondary hover:text-ink hover:bg-surface-container text-center transition-colors flex items-center justify-center gap-1"
                        >
                          <span className="material-symbols-outlined text-xs" aria-hidden="true">request_quote</span>
                          Rate card
                        </Link>
                      )}
                    </div>
                    {canDeactivate && (
                      <button
                        type="button"
                        onClick={() => setDeactivating(card)}
                        aria-label={`Deactivate ${card.display_name}`}
                        className="w-full py-1.5 border border-danger/20 text-danger hover:bg-danger/10 rounded-lg text-xs font-medium flex items-center justify-center gap-1 transition-colors"
                      >
                        <span className="material-symbols-outlined text-xs" aria-hidden="true">block</span>
                        Deactivate
                      </button>
                    )}
                  </div>
                </div>
              );
            })}
          </div>

          {inactiveAccounts.length > 0 && (
            <div className="bg-surface border border-border rounded-xl shadow-sm">
              <button
                type="button"
                onClick={() => setShowInactive(open => !open)}
                aria-expanded={showInactive}
                aria-controls={showInactive ? 'deactivated-accounts' : undefined}
                className="w-full px-4 py-3 flex items-center justify-between gap-2 text-sm font-medium text-ink hover:bg-surface-container-lowest rounded-xl transition-colors"
              >
                <span>Deactivated accounts ({inactiveAccounts.length})</span>
                <span className="material-symbols-outlined text-base text-secondary" aria-hidden="true">
                  {showInactive ? 'expand_less' : 'expand_more'}
                </span>
              </button>
              {showInactive && (
                <ul id="deactivated-accounts" className="divide-y divide-border border-t border-border">
                  {inactiveAccounts.map(acc => (
                    <li key={acc.id} className="px-4 py-2.5 flex items-center justify-between gap-3">
                      <div className="min-w-0 text-sm">
                        <span className="font-medium text-ink">{acc.display_name}</span>
                        <span className="ml-2 text-2xs text-secondary">
                          {marketplaceLabel(acc.marketplace)} · <span className="font-mono break-all">{acc.account_id}</span>
                        </span>
                      </div>
                      <button
                        type="button"
                        onClick={() => handleRestore(acc)}
                        disabled={restoringId === acc.id}
                        aria-label={`Restore ${acc.display_name}`}
                        className="shrink-0 py-1.5 px-3 border border-border rounded-lg text-xs font-medium text-primary hover:bg-surface-container disabled:opacity-50 transition-colors"
                      >
                        {restoringId === acc.id ? 'Restoring...' : 'Restore'}
                      </button>
                    </li>
                  ))}
                </ul>
              )}
            </div>
          )}

          <ConfirmDialog
            open={Boolean(deactivating)}
            busy={deactivateBusy}
            title={`Deactivate ${deactivating?.display_name || 'account'}?`}
            description={DEACTIVATE_HELP}
            confirmLabel="Deactivate"
            onClose={() => setDeactivating(null)}
            onConfirm={handleDeactivate}
          />
        </section>
      )}

      {/* TAB: ORGANIZATION PROFILE */}
      {activeTab === 'org' && (
        <section className="mb-8 max-w-2xl">
          <div className="bg-surface rounded-xl border border-border shadow-sm p-6">
            <h2 className="font-display text-headline-sm text-ink mb-4">Your account details</h2>
            <div className="flex items-center gap-4 mb-5">
              <div className="w-16 h-16 rounded-full bg-primary-container flex items-center justify-center text-on-primary-container text-xl font-medium">
                {currentUser?.username?.charAt(0) || 'U'}
              </div>
              <div>
                <div className="font-medium text-ink text-lg">{currentUser?.username || 'User'}</div>
                <div className="text-secondary">{currentUser?.email}</div>
              </div>
            </div>
            <div className="inline-flex items-center gap-1.5 px-3 py-1 bg-primary-container border border-primary/20 rounded-full text-primary text-xs font-medium capitalize">
              Role: {currentUser?.role || 'user'}
            </div>
          </div>
        </section>
      )}

      {/* TAB: SECURITY & AUDIT */}
      {activeTab === 'security' && (
        <div className="grid grid-cols-1 md:grid-cols-2 gap-8">
          <section>
            <h2 className="font-display text-headline-md text-ink mb-4">System settings</h2>
            <div className="bg-surface border border-border rounded-xl shadow-sm divide-y divide-border">
              <div className="p-6 flex items-center justify-between">
                <div>
                  <h3 className="font-semibold text-ink text-sm">Email notifications</h3>
                  <p className="text-secondary text-xs mt-1">Receive daily digests and critical alerts via email.</p>
                </div>
                <button 
                  onClick={() => setEmailNotifs(!emailNotifs)}
                  className={`w-10 h-6 rounded-full relative transition-colors ${emailNotifs ? 'bg-primary' : 'bg-surface-container-high'}`}
                >
                  <span className={`absolute top-1 bg-surface w-4 h-4 rounded-full transition shadow-sm ${emailNotifs ? 'right-1' : 'left-1'}`}></span>
                </button>
              </div>
              <div className="p-6 flex items-center justify-between">
                <div>
                  <h3 className="font-semibold text-ink text-sm">Two-factor authentication (2FA)</h3>
                  <p className="text-secondary text-xs mt-1">Require a second form of authentication for all users.</p>
                </div>
                <button 
                  onClick={() => setTwoFactor(!twoFactor)}
                  className={`w-10 h-6 rounded-full relative transition-colors ${twoFactor ? 'bg-primary' : 'bg-surface-container-high'}`}
                >
                  <span className={`absolute top-1 bg-surface w-4 h-4 rounded-full transition shadow-sm ${twoFactor ? 'right-1' : 'left-1'}`}></span>
                </button>
              </div>
              <div className="p-6 flex items-center justify-between">
                <div>
                  <h3 className="font-semibold text-ink text-sm">Weekly financial reports</h3>
                  <p className="text-secondary text-xs mt-1">Automatically generate and email weekly P&L reports.</p>
                </div>
                <button 
                  onClick={() => setWeeklyReports(!weeklyReports)}
                  className={`w-10 h-6 rounded-full relative transition-colors ${weeklyReports ? 'bg-primary' : 'bg-surface-container-high'}`}
                >
                  <span className={`absolute top-1 bg-surface w-4 h-4 rounded-full transition shadow-sm ${weeklyReports ? 'right-1' : 'left-1'}`}></span>
                </button>
              </div>
            </div>
          </section>

          <section>
            <div className="bg-surface rounded-xl border border-border shadow-sm p-6 mb-8">
              <h2 className="font-display text-headline-sm text-ink mb-2">Change password</h2>
              <p className="text-xs text-secondary mb-4">Update your login security credentials. Changes sync in local database and Firebase Auth.</p>
              
              <form onSubmit={handleSelfPasswordChange} className="space-y-4">
                <div>
                  <label htmlFor="self-new-password" className="block text-xs font-medium text-secondary mb-2">New secure password</label>
                  <input
                    id="self-new-password"
                    type="password"
                    value={selfNewPassword}
                    onChange={(e) => setSelfNewPassword(e.target.value)}
                    placeholder="At least 6 characters"
                    className="w-full px-3.5 py-2.5 bg-surface-container-low border border-border rounded-xl text-ink focus:outline-none focus:border-primary focus:ring-2 focus:ring-primary/10 text-sm transition"
                    required
                  />
                </div>
                <button
                  type="submit"
                  disabled={passwordLoading}
                  className="w-full py-2.5 px-4 bg-ink hover:bg-ink/90 disabled:opacity-50 text-surface rounded-xl font-medium text-sm transition-colors flex items-center justify-center gap-2"
                >
                  {passwordLoading ? 'Updating...' : 'Update password'}
                </button>
              </form>
            </div>

            <p className="text-xs text-secondary">
              Data coverage, row counts and upload status: <Link to="/upload" className="font-medium text-primary underline hover:no-underline">Data &amp; Setup → Uploads</Link>
            </p>
          </section>
        </div>
      )}

      {/* Invite User Modal */}
      {showInviteModal && (
        <div className="fixed inset-0 z-50 flex items-center justify-center p-4 modal-backdrop">
          <div className="bg-surface rounded-xl border border-border shadow-lg w-full max-w-lg overflow-hidden animate-fade-in">
            <div className="p-6 border-b border-border flex items-center justify-between">
              <div>
                <h2 className="font-display text-headline-sm text-ink mb-1">Add team member</h2>
                <p className="font-sans text-body-sm text-secondary">Register a new team member.</p>
              </div>
              <button onClick={() => setShowInviteModal(false)} className="text-outline hover:text-ink">
                <span className="material-symbols-outlined">close</span>
              </button>
            </div>
            <form onSubmit={handleCreateUser} className="p-6 space-y-4">
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
                <div>
                  <label htmlFor="invite-user-name" className="block text-xs font-medium text-secondary mb-1.5">Full name</label>
                  <input
                    id="invite-user-name"
                    type="text"
                    value={newUsername}
                    onChange={(e) => setNewUsername(e.target.value)}
                    placeholder="E.g. Pawan Shukla"
                    className="w-full px-3.5 py-2 bg-surface-container-low border border-border rounded-xl text-ink focus:outline-none focus:border-primary focus:ring-2 focus:ring-primary/10 text-sm transition"
                    required
                  />
                </div>
                <div>
                  <label htmlFor="invite-user-email" className="block text-xs font-medium text-secondary mb-1.5">Email address</label>
                  <input
                    id="invite-user-email"
                    type="email"
                    value={newEmail}
                    onChange={(e) => setNewEmail(e.target.value)}
                    placeholder="user@example.com"
                    className="w-full px-3.5 py-2 bg-surface-container-low border border-border rounded-xl text-ink focus:outline-none focus:border-primary focus:ring-2 focus:ring-primary/10 text-sm transition"
                    required
                  />
                </div>
                <div>
                  <label htmlFor="invite-user-password" className="block text-xs font-medium text-secondary mb-1.5">Initial password</label>
                  <input
                    id="invite-user-password"
                    type="text"
                    value={newPassword}
                    onChange={(e) => setNewPassword(e.target.value)}
                    placeholder="Minimum 8 characters"
                    minLength={8}
                    required
                    className="w-full px-3.5 py-2 bg-surface-container-low border border-border rounded-xl text-ink focus:outline-none focus:border-primary focus:ring-2 focus:ring-primary/10 text-sm transition"
                  />
                </div>
                <div>
                  <label htmlFor="invite-user-role" className="block text-xs font-medium text-secondary mb-1.5">Permission role</label>
                  <select
                    id="invite-user-role"
                    value={newRole}
                    onChange={(e) => setNewRole(e.target.value)}
                    className="w-full px-3.5 py-2 bg-surface-container-low border border-border rounded-xl text-ink focus:outline-none focus:border-primary focus:ring-2 focus:ring-primary/10 text-sm transition"
                  >
                    <option value="viewer">Viewer (read only)</option>
                    <option value="analyst">Analyst (reports and exports)</option>
                    <option value="operator">Operator (uploads and operations)</option>
                    <option value="admin">Administrator (configuration and users)</option>
                  </select>
                </div>
              </div>
              <div className="pt-4 flex justify-end gap-3">
                <button
                  type="button"
                  onClick={() => setShowInviteModal(false)}
                  className="py-2.5 px-5 hover:bg-surface-container-low text-secondary rounded-xl font-medium text-sm transition-colors border border-border"
                >
                  Cancel
                </button>
                <button
                  type="submit"
                  disabled={createLoading}
                  className="py-2.5 px-5 bg-primary hover:bg-primary/90 disabled:opacity-50 text-surface rounded-xl font-medium text-sm shadow-sm transition-colors"
                >
                  {createLoading ? 'Registering...' : 'Invite member'}
                </button>
              </div>
            </form>
          </div>
        </div>
      )}
      {/* MODAL: EDIT MARKETPLACE CREDENTIALS */}
      {editModalOpen && selectedAccount && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-scrim/40 backdrop-blur-xs p-4 animate-fade-in">
          <div className="bg-surface rounded-2xl max-w-lg w-full p-6 border border-border shadow-xl space-y-5 animate-scale-up">
            <div className="flex items-center justify-between pb-4 border-b border-border">
              <div className="flex items-center gap-3">
                <div className="w-10 h-10 rounded-xl bg-surface border border-border flex items-center justify-center p-1.5 shadow-xs">
                  {selectedAccount.logo_url ? (
                    <img
                      src={selectedAccount.logo_url}
                      alt={selectedAccount.display_name}
                      className="w-full h-full object-contain"
                      onError={(e) => { e.target.style.display = 'none'; }}
                    />
                  ) : (
                    <span className="material-symbols-outlined text-outline text-xl" aria-hidden="true">storefront</span>
                  )}
                </div>
                <div>
                  <h3 className="font-display text-lg font-semibold text-ink">
                    Configure {selectedAccount.display_name}
                  </h3>
                  <p className="text-xs text-secondary">
                    Channel key: <span className="font-mono text-ink font-medium">{selectedAccount.marketplace}</span> • Account: <span className="font-mono text-ink font-medium">{selectedAccount.account_id}</span>
                  </p>
                </div>
              </div>
              <button
                type="button"
                onClick={() => setEditModalOpen(false)}
                className="text-secondary hover:text-ink rounded-lg p-1.5 hover:bg-surface-container transition-colors"
              >
                <span className="material-symbols-outlined text-lg">close</span>
              </button>
            </div>

            {/* Invariant Note */}
            {selectedAccount.marketplace === 'myntra' && (
              <div className="bg-primary-container/30 border border-primary/20 rounded-xl p-3 text-xs flex items-start gap-2">
                <span className="material-symbols-outlined text-primary text-base shrink-0 mt-0.5">info</span>
                <div className="text-ink">
                  <strong className="text-primary font-medium">Strict Myntra invariant:</strong>
                  {selectedAccount.account_id === 'myntra_vb' && (
                    <span> Seller ID is strictly locked to <strong className="text-primary font-mono font-medium">10708</strong> for Myntra VB per accounting guidelines.</span>
                  )}
                  {selectedAccount.account_id === 'myntra_ej' && (
                    <span> Seller ID is strictly locked to <strong className="text-primary font-mono font-medium">45833</strong> for Myntra EJ per accounting guidelines.</span>
                  )}
                </div>
              </div>
            )}

            <form onSubmit={handleSaveAccount} className="space-y-4">
              <div>
                <label htmlFor="account-display-name" className="block text-xs font-medium text-secondary mb-1.5">
                  Display name
                </label>
                <input
                  id="account-display-name"
                  type="text"
                  value={modalDisplayName}
                  onChange={(e) => setModalDisplayName(e.target.value)}
                  className="w-full px-3.5 py-2 bg-surface-container-low border border-border rounded-xl text-ink focus:outline-none focus:border-primary text-sm font-medium"
                  required
                  pattern=".*\S.*"
                  title="Enter a display name"
                />
              </div>

              <div>
                <label htmlFor="account-seller-id" className="block text-xs font-medium text-secondary mb-1.5">
                  Seller / merchant ID
                </label>
                <input
                  id="account-seller-id"
                  type="text"
                  value={modalSellerId}
                  onChange={(e) => setModalSellerId(e.target.value)}
                  readOnly={selectedAccount.marketplace === 'myntra'}
                  placeholder="e.g. 10708, A21TJ6UNN4Z098"
                  className={`w-full px-3.5 py-2 bg-surface-container-low border border-border rounded-xl text-ink focus:outline-none focus:border-primary text-sm font-mono ${
                    selectedAccount.marketplace === 'myntra' ? 'bg-surface-container opacity-80 cursor-not-allowed' : ''
                  }`}
                />
                {selectedAccount.marketplace === 'myntra' && (
                  <p className="text-2xs text-secondary mt-1">Locked per Myntra legal entity accounting policy.</p>
                )}
              </div>

              <div>
                <label htmlFor="account-login-id" className="block text-xs font-medium text-secondary mb-1.5">
                  Login ID / username / email
                </label>
                <input
                  id="account-login-id"
                  type="text"
                  value={modalLoginId}
                  onChange={(e) => setModalLoginId(e.target.value)}
                  placeholder="seller@vbexports.co.in"
                  className="w-full px-3.5 py-2 bg-surface-container-low border border-border rounded-xl text-ink focus:outline-none focus:border-primary text-sm font-medium"
                />
              </div>

              <div>
                <div className="flex justify-between items-center mb-1.5">
                  <label htmlFor="account-password" className="text-xs font-medium text-secondary">
                    Portal password / token
                  </label>
                  {selectedAccount.has_password && (
                    <button
                      type="button"
                      onClick={handleToggleRevealPassword}
                      disabled={revealingPassword}
                      className="text-xs text-primary font-medium hover:underline flex items-center gap-1"
                    >
                      <span className="material-symbols-outlined text-[14px]">
                        {showPassword ? 'visibility_off' : 'visibility'}
                      </span>
                      {revealingPassword ? 'Decrypting...' : showPassword ? 'Hide password' : 'Show current password'}
                    </button>
                  )}
                </div>
                <div className="relative">
                  <input
                    id="account-password"
                    type={showPassword ? 'text' : 'password'}
                    value={modalPassword}
                    onChange={(e) => setModalPassword(e.target.value)}
                    placeholder={selectedAccount.has_password ? 'Leave empty to keep existing encrypted password' : 'Enter portal password'}
                    className="w-full px-3.5 py-2 bg-surface-container-low border border-border rounded-xl text-ink focus:outline-none focus:border-primary text-sm font-mono"
                  />
                </div>
                <p className="text-2xs text-secondary mt-1">
                  Stored securely using AES-256-GCM with distinct IVs. Never exposed in logs.
                </p>
              </div>

              <div>
                <label htmlFor="account-portal-url" className="block text-xs font-medium text-secondary mb-1.5">
                  Seller portal URL
                </label>
                <input
                  id="account-portal-url"
                  type="url"
                  value={modalPortalUrl}
                  onChange={(e) => setModalPortalUrl(e.target.value)}
                  placeholder="https://sellercentral.amazon.in/"
                  className="w-full px-3.5 py-2 bg-surface-container-low border border-border rounded-xl text-ink focus:outline-none focus:border-primary text-sm font-medium"
                />
              </div>

              <div className="pt-4 flex justify-end gap-3 border-t border-border">
                <button
                  type="button"
                  onClick={() => setEditModalOpen(false)}
                  className="py-2.5 px-5 hover:bg-surface-container text-secondary rounded-xl font-medium text-sm transition-colors border border-border"
                >
                  Cancel
                </button>
                <button
                  type="submit"
                  disabled={savingAccount}
                  className="py-2.5 px-5 bg-primary hover:bg-indigo-dark disabled:opacity-50 text-on-primary rounded-xl font-medium text-sm shadow-sm transition-colors flex items-center gap-2"
                >
                  <span className="material-symbols-outlined text-sm">lock</span>
                  {savingAccount ? 'Encrypting & saving...' : 'Save credentials'}
                </button>
              </div>
            </form>
          </div>
        </div>
      )}
    </div>
  );
}
