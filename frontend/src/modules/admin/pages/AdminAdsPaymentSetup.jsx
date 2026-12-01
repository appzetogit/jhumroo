import React, { useState, useEffect } from 'react';
import { BiCreditCard, BiSave, BiRefresh, BiTrash, BiPlus } from 'react-icons/bi';
import adService from '../../../services/adService';

const blankSlab = () => ({ price: '', reach: '' });

// Admin-defined ad plans: user pays `price`, ad reaches `reach` unique people over their chosen dates.
const AdminAdsPaymentSetup = () => {
  const [slabs, setSlabs] = useState([]);
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [message, setMessage] = useState({ text: '', type: '' });

  useEffect(() => {
    fetchPricing();
  }, []);

  const fetchPricing = async () => {
    setLoading(true);
    setMessage({ text: '', type: '' });
    try {
      const response = await adService.getPricingAdmin();
      if (response.success && response.slabs) setSlabs(response.slabs);
    } catch (error) {
      console.error('Error fetching ad plans:', error);
      setMessage({ text: 'Failed to load ad plans.', type: 'error' });
    } finally {
      setLoading(false);
    }
  };

  const setField = (i, field, value) =>
    setSlabs((prev) => prev.map((s, j) => (j === i ? { ...s, [field]: value } : s)));

  const handleSave = async (e) => {
    e.preventDefault();
    setMessage({ text: '', type: '' });
    const payload = slabs.map((s) => ({ price: Number(s.price), reach: Number(s.reach) }));
    if (!payload.length || payload.some((s) => !Number.isInteger(s.price) || s.price <= 0 || !Number.isInteger(s.reach) || s.reach <= 0)) {
      setMessage({ text: 'Every plan needs a whole-number price and reach above 0.', type: 'error' });
      return;
    }
    if (new Set(payload.map((s) => s.price)).size !== payload.length) {
      setMessage({ text: 'Each plan needs a different price.', type: 'error' });
      return;
    }
    setSaving(true);
    try {
      const response = await adService.updatePricingAdmin({ slabs: payload });
      if (response.success) {
        setMessage({ text: 'Ad plans saved. Users see them right away.', type: 'success' });
        setSlabs(response.slabs);
      }
    } catch (error) {
      console.error('Error updating ad plans:', error);
      setMessage({ text: error.response?.data?.message || error.message || 'Failed to save ad plans.', type: 'error' });
    } finally {
      setSaving(false);
    }
  };

  if (loading) {
    return (
      <div className="admin-page admin-loading">
        <div className="admin-loader"></div>
        <p>Loading ad plans...</p>
      </div>
    );
  }

  return (
    <div className="admin-page">
      <div className="admin-page-header">
        <div>
          <h1>Ads Payment Setup</h1>
          <p>Set ad plans: how much users pay and how many people the ad reaches.</p>
        </div>
        <button className="admin-secondary-btn" onClick={fetchPricing} disabled={saving}>
          <BiRefresh size={20} /> Reload
        </button>
      </div>

      <div className="admin-section" style={{ maxWidth: '720px' }}>
        <form onSubmit={handleSave} className="admin-card ads-payment-card">
          <div className="ads-payment-icon-header">
            <div className="ads-payment-icon-wrapper">
              <BiCreditCard size={32} />
            </div>
            <div>
              <h3>Ad Plans (Price → Reach)</h3>
              <p>The user picks a plan and a date range. The reach is spread evenly across those days, and the ad stops when the reach is complete or the end date passes. Reach = unique people.</p>
            </div>
          </div>

          <table className="slab-table">
            <thead>
              <tr>
                <th>Price (₹)</th>
                <th>Reach (people)</th>
                <th>₹ per 1000 reach</th>
                <th aria-label="Remove" />
              </tr>
            </thead>
            <tbody>
              {slabs.map((s, i) => (
                <tr key={i}>
                  <td>
                    <div className="price-input-wrapper">
                      <span className="currency-symbol">₹</span>
                      <input type="number" min="1" step="1" value={s.price} onChange={(e) => setField(i, 'price', e.target.value)} placeholder="150" aria-label={`Plan ${i + 1} price`} required />
                    </div>
                  </td>
                  <td>
                    <input className="reach-input" type="number" min="1" step="1" value={s.reach} onChange={(e) => setField(i, 'reach', e.target.value)} placeholder="900" aria-label={`Plan ${i + 1} reach`} required />
                  </td>
                  <td className="cpm">{Number(s.price) > 0 && Number(s.reach) > 0 ? `₹${((s.price / s.reach) * 1000).toFixed(0)}` : '—'}</td>
                  <td>
                    <button type="button" className="slab-remove" onClick={() => setSlabs((prev) => prev.filter((_, j) => j !== i))} disabled={slabs.length <= 1} aria-label={`Remove plan ${i + 1}`}>
                      <BiTrash size={18} />
                    </button>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>

          {slabs.length < 10 && (
            <button type="button" className="admin-secondary-btn slab-add" onClick={() => setSlabs((prev) => [...prev, blankSlab()])}>
              <BiPlus size={18} /> Add plan
            </button>
          )}

          {message.text && (
            <div className={`admin-alert ${message.type === 'success' ? 'alert-success' : 'alert-error'}`}>
              {message.text}
            </div>
          )}

          <div className="ads-payment-actions">
            <button type="submit" className="admin-primary-btn" disabled={saving}>
              <BiSave size={20} /> {saving ? 'Saving...' : 'Save Plans'}
            </button>
          </div>
        </form>
      </div>

      <style>{`
        .ads-payment-card {
          padding: 2rem;
          display: flex;
          flex-direction: column;
          gap: 1.5rem;
        }
        .ads-payment-icon-header {
          display: flex;
          align-items: center;
          gap: 1.25rem;
          border-bottom: 1px solid var(--admin-border);
          padding-bottom: 1.25rem;
        }
        .ads-payment-icon-wrapper {
          width: 56px;
          height: 56px;
          flex-shrink: 0;
          border-radius: 12px;
          background: rgba(254, 44, 85, 0.08);
          color: var(--admin-primary);
          display: flex;
          align-items: center;
          justify-content: center;
        }
        .ads-payment-icon-header h3 {
          font-size: 16px;
          font-weight: 700;
          margin-bottom: 4px;
        }
        .ads-payment-icon-header p {
          font-size: 13px;
          color: var(--admin-muted);
        }
        .slab-table {
          width: 100%;
          border-collapse: collapse;
        }
        .slab-table th {
          text-align: left;
          font-size: 12px;
          font-weight: 600;
          color: var(--admin-muted);
          padding: 0 8px 8px;
        }
        .slab-table td {
          padding: 6px 8px;
          vertical-align: middle;
        }
        .price-input-wrapper {
          position: relative;
          display: flex;
          align-items: center;
        }
        .currency-symbol {
          position: absolute;
          left: 14px;
          font-size: 16px;
          font-weight: 700;
          color: var(--admin-text);
        }
        .price-input-wrapper input,
        .reach-input {
          width: 100%;
          padding: 12px 14px;
          border: 1px solid rgba(0,0,0,0.1);
          border-radius: 10px;
          font-size: 15px;
          background: white;
          outline: none;
          transition: border-color 0.2s, box-shadow 0.2s;
        }
        .price-input-wrapper input {
          padding-left: 32px;
        }
        .price-input-wrapper input:focus,
        .reach-input:focus {
          border-color: var(--admin-primary);
          box-shadow: 0 0 0 4px rgba(254, 44, 85, 0.08);
        }
        .cpm {
          font-size: 13px;
          color: var(--admin-muted);
          white-space: nowrap;
        }
        .slab-remove {
          background: none;
          border: none;
          color: #dc3545;
          cursor: pointer;
          padding: 8px;
        }
        .slab-remove:disabled {
          opacity: 0.3;
          cursor: not-allowed;
        }
        .slab-add {
          align-self: flex-start;
        }
        .admin-alert {
          padding: 12px 16px;
          border-radius: 10px;
          font-size: 14px;
          font-weight: 500;
        }
        .alert-success {
          background: rgba(40, 167, 69, 0.08);
          color: #28a745;
          border: 1px solid rgba(40, 167, 69, 0.15);
        }
        .alert-error {
          background: rgba(220, 53, 69, 0.08);
          color: #dc3545;
          border: 1px solid rgba(220, 53, 69, 0.15);
        }
        .ads-payment-actions {
          display: flex;
          justify-content: flex-end;
        }
      `}</style>
    </div>
  );
};

export default AdminAdsPaymentSetup;
