import { useState, useEffect, useMemo, useRef } from 'react';
import { fetchAmazonRateRules, createAmazonRateRule, updateAmazonRateRule, deleteAmazonRateRule, fetchRateCardCategoryList } from '../api/client';
import { currency as amount } from '../utils/format';
import { useAuth } from '../context/AuthContext';
import AmazonPublishedRateCard from './AmazonPublishedRateCard';
import AmazonFeeWaivers from './AmazonFeeWaivers';

// Tabs come from the API's feeCatalog (AMAZON_FEE_CATALOG), so a fee the
// engine reconciles always has a tab; these are only the icons.
const TAB_ICONS = {
  commission: 'currency_rupee',
  fixed_closing_fee: 'sell',
  fba_pick_pack: 'inventory_2',
  fba_weight_handling: 'scale',
  technology_fee: 'computer',
  return_processing_fee: 'assignment_return',
  shipping_chargeback: 'local_shipping',
};

const EMPTY_RULE = {
  fee_code: 'commission', program: 'ALL', category: 'ALL', brand_name: '', weight_slab: '', shipping_zone: '',
  start_date: '', end_date: '', price_min: 0, price_max: 999999,
  calculation_basis: 'per_unit', rate: '', tax_rate: 0.18, priority: 0, notes: '',
};

function Field({ label, children, flex }) {
  return (
    <label className="flex flex-col gap-1 text-xs font-medium text-ink/80" style={{ flex }}>
      {label}
      {children}
    </label>
  );
}

function RuleForm({ catalog, tab, tabLabel, initialRule, onSave, onCancel, saving }) {
  const [form, setForm] = useState(() => ({
    ...(initialRule || EMPTY_RULE),
    fee_code: tab // auto-select the current tab fee code
  }));
  useEffect(() => {
    if (initialRule) setForm(initialRule);
    else setForm({ ...EMPTY_RULE, fee_code: tab });
  }, [initialRule, tab]);
  
  const patch = (key, value) => setForm(current => ({ ...current, [key]: value }));
  const selected = catalog.find(item => item.code === form.fee_code);

  const submit = event => {
    event.preventDefault();
    onSave({
      ...form,
      rate: Number(form.rate), tax_rate: Number(form.tax_rate), priority: Number(form.priority || 0),
      price_min: Number(form.price_min || 0), price_max: Number(form.price_max || 999999),
    });
  };

  return (
    <form onSubmit={submit} className="rounded-xl border border-primary/20 bg-primary-container/30 p-4 mb-4">
      <div className="mb-3 flex items-start justify-between gap-4">
        <div>
          <h3 className="text-sm font-semibold text-ink">{initialRule?.id ? 'Edit rate parameter' : 'Add rate parameter'}</h3>
          <p className="mt-0.5 text-xs text-secondary">Settings for {tabLabel}</p>
        </div>
      </div>
      <div className="flex flex-wrap gap-4">
        <Field label="Fee type" flex="1 1 120px">
          <select value={form.fee_code} disabled={!!initialRule?.id} title={initialRule?.id ? 'Fee type cannot change while editing — delete and re-add the rule to move it' : undefined} onChange={e => {
            const next = catalog.find(c => c.code === e.target.value);
            if (!next) return;
            patch('fee_code', next.code);
            patch('program', next.programs.includes('ALL') ? 'ALL' : next.programs[0]);
            patch('calculation_basis', next.defaultBasis);
          }} className="input bg-white disabled:opacity-60">
            {catalog.map(c => <option key={c.code} value={c.code}>{c.label}</option>)}
          </select>
        </Field>
        <Field label="Program" flex="1 1 100px">
          <select value={form.program} onChange={e => patch('program', e.target.value)} className="input bg-white" disabled={selected?.programs.length === 1}>
            {selected?.programs?.map(p => <option key={p} value={p}>{p}</option>)}
          </select>
        </Field>
        <Field label="Category / FSN" flex="1 1 120px">
          <input value={form.category} onChange={e => patch('category', e.target.value)} placeholder="ALL" className="input uppercase bg-white" />
        </Field>
        <Field label="Brand" flex="1 1 120px">
          <input value={form.brand_name || ''} onChange={e => patch('brand_name', e.target.value)} placeholder="Any brand" className="input uppercase bg-white" />
        </Field>
        <Field label="Weight slab" flex="1 1 100px">
          <input value={form.weight_slab || ''} onChange={e => patch('weight_slab', e.target.value)} placeholder="kg band, e.g. 0.5-1" className="input bg-white" />
        </Field>
        <Field label="Zone" flex="1 1 100px">
          <select value={form.shipping_zone || ''} onChange={e => patch('shipping_zone', e.target.value)} className="input bg-white">
            <option value="">Any zone</option>
            <option value="Local">Local</option>
            <option value="Regional">Regional</option>
            <option value="National">National</option>
          </select>
        </Field>
        <Field label="Basis" flex="1 1 120px">
          <select value={form.calculation_basis} onChange={e => patch('calculation_basis', e.target.value)} className="input bg-white">
            <option value="per_unit">Flat ₹ per unit</option>
            <option value="per_order_line">Flat ₹ per line</option>
            <option value="percent_of_sale">% of sale amount</option>
          </select>
        </Field>
        <Field label="From ₹" flex="1 1 80px">
          <input min="0" step="0.01" type="number" value={form.price_min} onChange={e => patch('price_min', e.target.value)} className="input bg-white" />
        </Field>
        <Field label="To ₹" flex="1 1 80px">
          <input min="0" step="0.01" type="number" value={form.price_max} onChange={e => patch('price_max', e.target.value)} className="input bg-white" />
        </Field>
        <Field label={form.calculation_basis === 'percent_of_sale' ? 'Rate (0.15 = 15%)' : 'Fee rate (₹)'} flex="1 1 100px">
          <input required min="0" step="0.0001" type="number" value={form.rate} onChange={e => patch('rate', e.target.value)} className="input bg-white tabular-nums text-primary" />
        </Field>
      </div>
      <div className="mt-4 flex flex-wrap gap-4 border-t border-border pt-4">
        <Field label="GST rate (0.18 = 18%)" flex="1 1 120px">
          <input required min="0" max="1" step="0.0001" type="number" value={form.tax_rate} onChange={e => patch('tax_rate', e.target.value)} className="input bg-white" />
        </Field>
        <Field label="Valid from" flex="1 1 120px">
          <input type="date" value={form.start_date || ''} onChange={e => patch('start_date', e.target.value)} className="input bg-white" />
        </Field>
        <Field label="Valid to (optional)" flex="1 1 120px">
          <input type="date" value={form.end_date || ''} min={form.start_date || undefined} onChange={e => patch('end_date', e.target.value)} className="input bg-white" />
        </Field>
        <Field label="Priority (higher wins)" flex="1 1 90px">
          <input type="number" step="1" value={form.priority ?? 0} onChange={e => patch('priority', e.target.value)} className="input bg-white" />
        </Field>
        <Field label="Notes" flex="1 1 200px">
          <input value={form.notes || ''} onChange={e => patch('notes', e.target.value)} placeholder="Rate card reference" className="input bg-white" />
        </Field>
        <div className="flex-1 flex justify-end items-end gap-3 min-w-[200px]">
          <button type="button" onClick={onCancel} className="rounded-lg px-3 py-1.5 text-xs font-medium text-secondary hover:text-ink focus-visible:ring-2 focus-visible:ring-primary/40">Cancel</button>
          <button type="submit" disabled={saving} aria-busy={saving} className="rounded-lg bg-primary px-5 py-2 text-xs font-medium text-white hover:bg-primary/90 disabled:opacity-50 focus-visible:ring-2 focus-visible:ring-primary/40 focus-visible:ring-offset-2">
            {saving ? 'Saving…' : initialRule?.id ? 'Save change' : 'Add rate parameter'}
          </button>
        </div>
      </div>
    </form>
  );
}

function RuleTable({ rules, onEdit, onDelete, deleting, loading }) {
  if (!rules.length) return <p className="p-8 text-center text-sm text-secondary">No configured rules for this fee type.</p>;
  return (
    <div className="overflow-x-auto">
      <table className="w-full min-w-[1000px] text-xs">
        <thead className="border-b border-border bg-surface-container-low text-left text-secondary">
          <tr className="[&>th]:font-medium">
            <th className="px-4 py-2.5">Program</th>
            <th className="px-4 py-2.5">Category / brand</th>
            <th className="px-4 py-2.5">Sale value / weight</th>
            <th className="px-4 py-2.5">Basis</th>
            <th className="px-4 py-2.5 text-right text-ink">Rate</th>
            <th className="px-4 py-2.5">Valid from</th>
            <th className="px-4 py-2.5">Valid to</th>
            <th className="px-4 py-2.5 text-right">Priority</th>
            <th className="px-4 py-2.5" />
          </tr>
        </thead>
        <tbody className="divide-y divide-border">
          {rules.map(rule => (
            <tr key={rule.id} className={!rule.is_active ? 'opacity-50 bg-surface-container-lowest' : 'hover:bg-surface-container-low'}>
              <td className="px-4 py-3 text-ink font-medium">
                {rule.program}
                {rule.source === 'amazon_published' && <div className="text-2xs font-normal text-secondary">Published card</div>}
              </td>
              <td className="px-4 py-3">
                <div className="text-ink uppercase">{rule.category}</div>
                {rule.brand_name && <div className="text-2xs text-secondary">{rule.brand_name}</div>}
              </td>
              <td className="px-4 py-3 text-secondary tabular-nums">
                {rule.price_min > 0 || rule.price_max < 999999 ? `₹${rule.price_min} - ₹${rule.price_max}` : 'Any price'}
                {rule.weight_slab && <div className="text-xs text-ink">{rule.weight_slab}{/^[\d.\s-]+$/.test(rule.weight_slab) ? ' kg' : ''}{rule.shipping_zone ? ` · ${rule.shipping_zone}` : ''}</div>}
              </td>
              <td className="px-4 py-3 text-secondary">{rule.calculation_basis}</td>
              <td className="px-4 py-3 text-right text-ink font-semibold tabular-nums">
                {rule.calculation_basis === 'percent_of_sale' ? `${(Number(rule.rate) * 100).toFixed(2)}%` : amount(rule.rate)}
                <div className="text-2xs text-secondary font-sans font-normal">{Number(rule.rate) === 0 ? 'Waived' : `+${(Number(rule.tax_rate) * 100).toFixed(0)}% GST`}</div>
              </td>
              <td className="px-4 py-3 text-secondary tabular-nums">
                {rule.start_date ? rule.start_date.slice(0,10) : 'Always'}
              </td>
              <td className="px-4 py-3 text-secondary tabular-nums">
                {rule.end_date ? rule.end_date.slice(0,10) : 'Ongoing'}
              </td>
              <td className="px-4 py-3 text-right tabular-nums text-secondary">{Number(rule.priority || 0)}</td>
              <td className="px-4 py-3 text-right">
                <button type="button" onClick={() => onEdit(rule)} disabled={loading} className="mr-2 rounded px-3 py-1.5 text-xs font-medium text-primary transition-colors hover:bg-surface-container disabled:opacity-50 focus-visible:ring-2 focus-visible:ring-primary/40">Edit</button>
                <button type="button" onClick={() => onDelete(rule)} disabled={loading || deleting === rule.id} className="rounded px-3 py-1.5 text-xs font-medium text-rose-600 transition-colors hover:bg-rose-50 disabled:opacity-50 focus-visible:ring-2 focus-visible:ring-rose-400">Del</button>
              </td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

export default function AmazonRateCardEditor({ sellerAccount = 'default' }) {
  const { user } = useAuth();
  const isAdmin = user?.role === 'admin';
  const [data, setData] = useState({ rules: [], feeCatalog: [] });
  const [categories, setCategories] = useState([]);
  const [tab, setTab] = useState('commission');
  const [editing, setEditing] = useState(null);
  const [saving, setSaving] = useState(false);
  const [deleting, setDeleting] = useState(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState('');
  const [showMissing, setShowMissing] = useState(true);
  const [view, setView] = useState('rates');

  // Scope guard: a late response for the previous account must not render
  // under the newly selected one (its rules would then save under the
  // wrong account and move between accounts).
  const loadSeq = useRef(0);
  const accountRef = useRef(sellerAccount);
  accountRef.current = sellerAccount;

  const loadData = () => {
    const seq = ++loadSeq.current;
    const account = sellerAccount;
    const current = () => seq === loadSeq.current && account === accountRef.current;
    setLoading(true);
    const rulesRequest = fetchAmazonRateRules(account)
      .then(res => { if (current()) setData({ rules: res?.rules || [], feeCatalog: res?.feeCatalog || [] }); })
      .catch(err => { if (current()) setError(err.message); });
    const categoriesRequest = fetchRateCardCategoryList('amazon', account, false)
      .then(res => { if (current()) setCategories(res.categories || []); })
      .catch(console.error);
    Promise.allSettled([rulesRequest, categoriesRequest])
      .then(() => { if (current()) setLoading(false); });
  };

  useEffect(() => {
    // Clear the previous account's rules/categories immediately: while the
    // new load is in flight nothing account-specific is shown or editable.
    // An edit in progress belongs to the account its rule was loaded under.
    setEditing(null);
    setError('');
    setData(currentData => ({ ...currentData, rules: [] }));
    setCategories([]);
    loadData();
  }, [sellerAccount]);

  const saveRule = async (values) => {
    const account = sellerAccount;
    const savedForm = editing;
    setSaving(true);
    setError('');
    try {
      if (savedForm?.id) await updateAmazonRateRule(savedForm.id, { ...values, seller_account: account });
      else await createAmazonRateRule({ ...values, seller_account: account });
      // Close the form only if it is still the one this save started from
      // and its account is still selected: after a switch, the mounted
      // editor may already hold the new account's unsaved form.
      setEditing(current => (current === savedForm && account === accountRef.current ? null : current));
      // Reload only if this account is still selected: a stale reload would
      // bump the sequence and discard the new account's in-flight load.
      if (account === accountRef.current) loadData();
    } catch (err) {
      if (account === accountRef.current) setError(err?.response?.data?.error || err.message || 'Could not save the rate parameter');
    } finally {
      setSaving(false);
    }
  };

  const removeRule = async (rule) => {
    if (!window.confirm('Delete this rule?')) return;
    const account = sellerAccount;
    setDeleting(rule.id);
    setError('');
    try {
      await deleteAmazonRateRule(rule.id);
      if (account === accountRef.current) loadData();
    } catch (err) {
      setError(err?.response?.data?.error || err.message || 'Could not remove the rate parameter');
    } finally {
      setDeleting(null);
    }
  };

  const tabs = (data.feeCatalog || []).map(item => ({ id: item.code, label: item.label, icon: TAB_ICONS[item.code] || 'payments' }));
  const activeTabConfig = tabs.find(t => t.id === tab) || { id: tab, label: tab.replace(/_/g, ' '), icon: TAB_ICONS[tab] || 'payments' };
  const currentRules = data.rules.filter(r => r.fee_code === tab);
  
  // Calculate missing categories
  const missingCategories = useMemo(() => {
    const configuredCats = new Set(currentRules.map(r => r.category.toUpperCase()));
    if (configuredCats.has('ALL')) return []; // 'ALL' covers everything
    return categories.filter(c => c && !configuredCats.has(c.toUpperCase()));
  }, [categories, currentRules]);

  return (
    <div className="space-y-4">
      <div role="group" aria-label="Amazon rate card view" className="flex gap-2">
        {[['rates', 'Rates'], ['waivers', 'Event waivers']].map(([id, label]) => (
          <button key={id} type="button" aria-pressed={view === id} onClick={() => setView(id)}
            className={`rounded-full border px-4 py-2 text-xs font-medium focus-visible:ring-2 focus-visible:ring-primary/40 ${view === id ? 'border-primary bg-primary text-on-primary' : 'border-border text-secondary hover:bg-surface-container-low'}`}>
            {label}
          </button>
        ))}
      </div>
      {view === 'waivers' ? <AmazonFeeWaivers sellerAccount={sellerAccount} isAdmin={isAdmin} /> : <>
      <AmazonPublishedRateCard sellerAccount={sellerAccount} isAdmin={isAdmin} onLoaded={loadData} />
      {/* Fee type tabs */}
      <div className="bg-surface rounded-2xl border border-border/80 shadow-sm overflow-hidden">
        <div className="border-b border-border px-3 pt-3 flex gap-1 flex-wrap bg-surface-container-low/40">
          {tabs.map(t => {
            const isAct = tab === t.id;
            return (
              <button key={t.id} type="button" aria-pressed={isAct} onClick={() => { setTab(t.id); setEditing(null); }}
                className={`flex items-center gap-1.5 px-4 py-2.5 text-sm font-medium rounded-t-xl transition focus-visible:ring-2 focus-visible:ring-primary/40 ${
                  isAct
                    ? 'bg-primary text-on-primary -mb-px border border-b-white border-border'
                    : 'text-secondary hover:text-ink hover:bg-surface-container-low'
                }`}>
                <span className="material-symbols-outlined text-[18px]" aria-hidden="true">{t.icon}</span>
                {t.label}
              </button>
            );
          })}
        </div>

        <div className="p-4 sm:p-6">
          {/* Missing Categories Panel */}
          {missingCategories.length > 0 && (
            <div className="mb-6 rounded-xl border border-orange-200 bg-orange-50/50 overflow-hidden">
              <button
                type="button"
                onClick={() => setShowMissing(!showMissing)}
                  aria-expanded={showMissing}
                  className="w-full flex items-center justify-between px-4 py-3 text-left hover:bg-orange-100/50 transition-colors focus-visible:ring-2 focus-visible:ring-orange-400"
                >
                  <div className="flex items-center gap-3">
                    <div className="flex h-8 w-8 items-center justify-center rounded-lg bg-orange-500 text-white shadow-sm">
                      <span className="material-symbols-outlined text-[18px]" aria-hidden="true">{activeTabConfig.icon}</span>
                    </div>
                  <h3 className="text-sm font-semibold text-orange-950">
                    {missingCategories.length} categories missing {activeTabConfig.label}
                  </h3>
                </div>
                <span className="text-xs font-medium text-orange-600">{showMissing ? 'Hide' : 'Show'}</span>
              </button>
              
              {showMissing && (
                <div className="px-4 pb-4 border-t border-orange-100/80">
                  <p className="text-2xs text-secondary py-2">
                    A charged {activeTabConfig.label.toLowerCase()} without a rule shows as "not configured" in Payment Check. Configure each category, or add an 'ALL' rule.
                  </p>
                  <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-2">
                    {missingCategories.map(cat => (
                      <div key={cat} className="rounded-lg border border-orange-200/80 bg-surface p-2.5">
                        <button
                          type="button"
                          disabled={loading}
                          onClick={() => { setEditing({ ...EMPTY_RULE, fee_code: tab, category: cat }); setShowMissing(false); }}
                          className="group flex w-full items-center justify-between gap-2 text-left disabled:opacity-50 focus-visible:ring-2 focus-visible:ring-primary/40"
                        >
                          <span className="text-xs font-medium text-ink truncate uppercase">{cat}</span>
                          <span className="shrink-0 text-2xs font-medium text-primary bg-primary-container px-2 py-0.5 rounded-md group-hover:bg-primary-container">
                            + Add
                          </span>
                        </button>
                      </div>
                    ))}
                  </div>
                </div>
              )}
            </div>
          )}

          <div className="flex items-center justify-between mb-4">
            <h2 className="text-base font-semibold text-ink">{activeTabConfig.label} rates</h2>
            {isAdmin && !editing && (
              <button type="button" onClick={() => setEditing({ ...EMPTY_RULE, fee_code: tab })} className="inline-flex items-center gap-1.5 rounded-full bg-primary px-4 py-2 text-xs font-medium text-white hover:bg-primary/90 focus-visible:ring-2 focus-visible:ring-primary/40 focus-visible:ring-offset-2">
                <span className="material-symbols-outlined text-[16px]" aria-hidden="true">add</span>
                Add {activeTabConfig.label}
              </button>
            )}
          </div>

          {error && <div className="mb-4 rounded border border-rose-200 bg-rose-50 px-3 py-2 text-xs font-medium text-rose-700" role="alert">{error}</div>}

          {isAdmin && editing && (
            <RuleForm catalog={data.feeCatalog} tab={tab} tabLabel={activeTabConfig.label} initialRule={editing} onSave={saveRule} onCancel={() => setEditing(null)} saving={saving} />
          )}
          
          <div className="rounded-xl border border-border bg-surface overflow-hidden">
            <RuleTable rules={currentRules} onEdit={setEditing} onDelete={removeRule} deleting={deleting} loading={loading} />
          </div>
          
          {!isAdmin && <p className="mt-4 text-xs text-secondary text-center">Only an admin can change the verified rate parameters.</p>}
        </div>
      </div>
      </>}
    </div>
  );
}
