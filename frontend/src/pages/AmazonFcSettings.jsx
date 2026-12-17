import React, { useState, useEffect, useCallback } from 'react';
import { Trash2, Edit2, Plus, X } from 'lucide-react';
import { fetchAmazonFcMaster, removeAmazonFc, saveAmazonFc } from '../api/client';

export default function AmazonFcSettings() {
  const [fcs, setFcs] = useState([]);
  const [loading, setLoading] = useState(true);
  const [isModalOpen, setIsModalOpen] = useState(false);
  const [formData, setFormData] = useState({ fc_code: '', city: '', state: '', fc_type: 'FBA' });
  const [isEditing, setIsEditing] = useState(false);
  const [error, setError] = useState(null);

  const fetchFcs = useCallback(async () => {
    try {
      setError(null);
      setFcs(await fetchAmazonFcMaster());
    } catch (err) {
      console.error(err);
      setError(err.response?.data?.error || err.message || 'Failed to fetch FCs');
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void fetchFcs();
  }, [fetchFcs]);

  const handleSubmit = async (e) => {
    e.preventDefault();
    try {
      setError(null);
      await saveAmazonFc(formData);
      setIsModalOpen(false);
      setFormData({ fc_code: '', city: '', state: '', fc_type: 'FBA' });
      setIsEditing(false);
      await fetchFcs();
    } catch (err) {
      setError(err.response?.data?.error || err.message || 'Failed to save FC');
    }
  };

  const handleDelete = async (code) => {
    if (!window.confirm(`Are you sure you want to delete FC ${code}?`)) return;
    try {
      setError(null);
      await removeAmazonFc(code);
      await fetchFcs();
    } catch (err) {
      setError(err.response?.data?.error || err.message || 'Failed to delete FC');
    }
  };

  const openEdit = (fc) => {
    setFormData(fc);
    setIsEditing(true);
    setIsModalOpen(true);
  };

  const openNew = () => {
    setFormData({ fc_code: '', city: '', state: '', fc_type: 'FBA' });
    setIsEditing(false);
    setIsModalOpen(true);
  };

  return (
    <div className="p-6 max-w-5xl mx-auto space-y-6">
      <div className="flex justify-between items-center">
        <div>
          <h1 className="font-display text-headline-lg font-semibold text-ink">Amazon Fulfillment Centers</h1>
          <p className="text-sm text-secondary mt-1">
            Manage the list of Amazon FCs to enable accurate local, regional, and national shipping zone calculations.
          </p>
        </div>
        <button
          onClick={openNew}
          className="flex items-center gap-2 bg-primary text-on-primary px-4 py-2 rounded-lg font-medium hover:bg-indigo-dark transition-colors"
        >
          <Plus size={18} /> Add new FC
        </button>
      </div>

      {error && (
        <div className="bg-red-50 text-red-600 p-4 rounded-lg border border-red-100 flex justify-between items-center">
          <span>{error}</span>
          <button type="button" aria-label="Dismiss error" onClick={() => setError(null)}><X size={18} aria-hidden="true" /></button>
        </div>
      )}

      <div className="bg-surface border border-border rounded-xl shadow-sm overflow-hidden">
        <div className="overflow-x-auto">
          <table className="w-full text-left text-sm text-secondary">
            <thead className="bg-surface-container-low text-ink border-b border-border">
              <tr>
                <th className="px-6 py-4 font-medium">FC code</th>
                <th className="px-6 py-4 font-medium">City</th>
                <th className="px-6 py-4 font-medium">State</th>
                <th className="px-6 py-4 font-medium">FC type</th>
                <th className="px-6 py-4 font-medium text-right">Actions</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-border">
              {loading ? (
                <tr>
                  <td colSpan="5" className="px-6 py-8 text-center text-secondary">Loading...</td>
                </tr>
              ) : fcs.length === 0 ? (
                <tr>
                  <td colSpan="5" className="px-6 py-8 text-center text-secondary">No FCs found. Add one to get started.</td>
                </tr>
              ) : (
                fcs.map((fc) => (
                  <tr key={fc.fc_code} className="hover:bg-surface-container-low/50 transition-colors">
                    <td className="px-6 py-4 font-medium text-ink">{fc.fc_code}</td>
                    <td className="px-6 py-4">{fc.city}</td>
                    <td className="px-6 py-4">
                      <span className="inline-flex items-center px-2.5 py-0.5 rounded-full text-xs font-medium bg-blue-50 text-blue-700">
                        {fc.state}
                      </span>
                    </td>
                    <td className="px-6 py-4">
                      <span className={`inline-flex items-center px-2.5 py-0.5 rounded-full text-xs font-medium ${fc.fc_type === 'Flex' ? 'bg-purple-50 text-purple-700' : 'bg-orange-50 text-orange-700'}`}>
                        {fc.fc_type || 'FBA'}
                      </span>
                    </td>
                    <td className="px-6 py-4 text-right space-x-3">
                      <button
                        onClick={() => openEdit(fc)}
                        className="text-outline hover:text-blue-600 transition-colors"
                        title="Edit FC"
                      >
                        <Edit2 size={16} />
                      </button>
                      <button
                        onClick={() => handleDelete(fc.fc_code)}
                        className="text-outline hover:text-red-600 transition-colors"
                        title="Delete FC"
                      >
                        <Trash2 size={16} />
                      </button>
                    </td>
                  </tr>
                ))
              )}
            </tbody>
          </table>
        </div>
      </div>

      {/* Modal */}
      {isModalOpen && (
        <div className="fixed inset-0 modal-backdrop flex items-center justify-center z-50 p-4">
          <div className="bg-surface rounded-xl shadow-xl w-full max-w-md overflow-hidden flex flex-col">
            <div className="px-6 py-4 border-b border-border flex justify-between items-center bg-surface-container-low/50">
              <h2 className="text-lg font-semibold text-ink">
                {isEditing ? 'Edit fulfillment center' : 'Add new fulfillment center'}
              </h2>
              <button
                type="button"
                aria-label="Close"
                onClick={() => setIsModalOpen(false)}
                className="text-outline hover:text-secondary transition-colors"
              >
                <X size={20} aria-hidden="true" />
              </button>
            </div>
            
            <form onSubmit={handleSubmit} className="flex-1 flex flex-col p-6 space-y-4">
              <div>
                <label htmlFor="fc-code" className="block text-sm font-medium text-ink mb-1">
                  FC code (e.g. BOM5)
                </label>
                <input
                  id="fc-code"
                  type="text"
                  required
                  disabled={isEditing}
                  value={formData.fc_code}
                  onChange={e => setFormData({ ...formData, fc_code: e.target.value })}
                  className="w-full px-4 py-2 bg-surface-container-low border border-border rounded-lg focus:bg-surface focus:ring-2 focus:ring-primary/30 focus:border-transparent outline-none transition disabled:opacity-50"
                  placeholder="FC code"
                />
              </div>
              
              <div>
                <label htmlFor="fc-city" className="block text-sm font-medium text-ink mb-1">
                  Ship from city (e.g. Bhiwandi)
                </label>
                <input
                  id="fc-city"
                  type="text"
                  required
                  value={formData.city}
                  onChange={e => setFormData({ ...formData, city: e.target.value })}
                  className="w-full px-4 py-2 bg-surface-container-low border border-border rounded-lg focus:bg-surface focus:ring-2 focus:ring-primary/30 focus:border-transparent outline-none transition"
                  placeholder="City"
                />
              </div>
              
              <div>
                <label htmlFor="fc-state" className="block text-sm font-medium text-ink mb-1">
                  Ship from state (e.g. MAHARASHTRA)
                </label>
                <input
                  id="fc-state"
                  type="text"
                  required
                  value={formData.state}
                  onChange={e => setFormData({ ...formData, state: e.target.value })}
                  className="w-full px-4 py-2 bg-surface-container-low border border-border rounded-lg focus:bg-surface focus:ring-2 focus:ring-primary/30 focus:border-transparent outline-none transition"
                  placeholder="State"
                />
                <p className="text-xs text-secondary mt-2">
                  State name must match Amazon's region lists exactly (e.g., DELHI, GUJARAT, UTTAR PRADESH).
                </p>
              </div>

              <div>
                <label htmlFor="fc-type" className="block text-sm font-medium text-ink mb-1">
                  FC type (FBA or Flex)
                </label>
                <select
                  id="fc-type"
                  value={formData.fc_type || 'FBA'}
                  onChange={e => setFormData({ ...formData, fc_type: e.target.value })}
                  className="w-full px-4 py-2 bg-surface-container-low border border-border rounded-lg focus:bg-surface focus:ring-2 focus:ring-primary/30 focus:border-transparent outline-none transition"
                >
                  <option value="FBA">FBA (Amazon fulfillment)</option>
                  <option value="Flex">Flex (merchant fulfillment)</option>
                </select>
              </div>

              <div className="pt-4 flex justify-end gap-3 border-t border-border">
                <button
                  type="button"
                  onClick={() => setIsModalOpen(false)}
                  className="px-4 py-2 text-sm font-medium text-secondary hover:text-ink hover:bg-surface-container rounded-lg transition-colors"
                >
                  Cancel
                </button>
                <button
                  type="submit"
                  className="px-4 py-2 text-sm font-medium text-on-primary bg-primary hover:bg-indigo-dark rounded-lg transition-colors shadow-sm"
                >
                  {isEditing ? 'Save changes' : 'Add FC'}
                </button>
              </div>
            </form>
          </div>
        </div>
      )}
    </div>
  );
}
