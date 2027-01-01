import express from 'express';
import { getPool } from '../db/index.js';
import { requireRole, requireAdmin } from '../utils/authMiddleware.js';
import { encryptCredential, decryptCredential, decryptCredentialWithKeyInfo, maskCredential } from '../utils/credentialCrypto.js';
import { writeAudit } from '../services/auditLog.js';

const router = express.Router();

// The single seller-account registry (Administration → Marketplace Accounts):
// only this API creates, deactivates or restores marketplace_accounts rows;
// Rate Cards just reads them through GET /api/rate-card/accounts.
// Account ids are free text, but Rate Cards carries them in its URL and that
// parser (frontend/src/utils/rateCardLinks.js) drops control characters and
// anything over 256 characters.
const MAX_ACCOUNT_ID_LENGTH = 128;
const CONTROL_CHARS = /\p{Cc}/u;
// A format check, not an allow-list: a new portal must stay addable
// (Automated Marketplace Discovery).
const MARKETPLACE_SLUG = /^[a-z0-9_]{1,32}$/;
const MYNTRA_ACCOUNTS = new Set(['myntra_vb', 'myntra_ej']);
// Account ids are BIGINT (19 digits in production); a 32-bit cap refused every real account.
const BIGINT_MAX = 9223372036854775807n;
const isAccountId = id => /^[1-9]\d{0,18}$/.test(id) && BigInt(id) <= BIGINT_MAX;

// Every marketplace keeps its default account, and Myntra uploads need VB and EJ active.
function isProtectedAccount({ marketplace, account_id }) {
  return account_id === 'default' || (marketplace === 'myntra' && MYNTRA_ACCOUNTS.has(account_id));
}

/**
 * Standard Brandfetch logos and portal URLs fallback map
 */
export const DEFAULT_MARKETPLACE_METADATA = {
  amazon: {
    display_name: 'Amazon IN',
    portal_url: 'https://sellercentral.amazon.in/',
    logo_url: 'https://cdn.brandfetch.io/idomDO5Jzv/w/128/h/128/fallback/lettermark/icon.webp?c=1ax1793177472711idZyD0yYjDdIjVoG73',
  },
  flipkart: {
    display_name: 'Flipkart',
    portal_url: 'https://seller.flipkart.com/',
    logo_url: 'https://cdn.brandfetch.io/idWdImNSUt/w/128/h/128/fallback/lettermark/icon.webp?c=1ax1793177459816idZyD0yYjDWqQ88x6B',
  },
  myntra: {
    display_name: 'Myntra',
    portal_url: 'https://partners.myntra.com/',
    logo_url: 'https://cdn.brandfetch.io/idDW82Qwj2/w/128/h/128/fallback/lettermark/icon.webp?c=1ax1793177484037idZyD0yYjDtAenWdeL',
  },
  ajio: {
    display_name: 'Reliance Retail (AJIO)',
    portal_url: 'https://supplier.ajio.com/',
    logo_url: 'https://cdn.brandfetch.io/idr5xgDFc2/w/128/h/128/fallback/lettermark/icon.webp?c=1ax1793177490710idZyD0yYjDeHmQHVu1',
  },
  meesho: {
    display_name: 'Meesho',
    portal_url: 'https://supplier.meesho.com/',
    logo_url: 'https://cdn.brandfetch.io/idyeTDctmi/w/128/h/128/fallback/lettermark/icon.webp?c=1ax1793177498057idZyD0yYjDdWnJrl50',
  },
  cocoblu: {
    display_name: 'Cocoblu Retails',
    portal_url: 'https://cocoblu.biz/',
    logo_url: 'https://cdn.brandfetch.io/iduQ6iAglk/w/128/h/128/fallback/lettermark/icon.webp?c=1ax1793177520125idZyD0yYjDnFplzDd_',
  },
  shopify: {
    display_name: 'Shopify',
    portal_url: 'https://admin.shopify.com/',
    logo_url: 'https://cdn.brandfetch.io/idAgPm7IvG/w/128/h/128/fallback/lettermark/icon.webp?c=1ax1793177511905idZyD0yYjDkUgFPWU1',
  },
};

/**
 * GET /api/marketplace-accounts
 * 
 * Lists all marketplace accounts with Brandfetch logos, masked passwords,
 * and current configuration state. Analyst or above: rows carry login and
 * seller ids. ?include_inactive=1 adds deactivated accounts (Admin restore list).
 */
router.get('/', requireRole('analyst', 'operator', 'admin'), async (req, res) => {
  const includeInactive = req.query.include_inactive === '1';
  try {
    const pool = getPool();
    const { rows } = await pool.query(`
      SELECT 
        id,
        marketplace,
        account_id,
        display_name,
        seller_id,
        login_id,
        password_encrypted,
        portal_url,
        logo_url,
        auth_type,
        metadata,
        is_active,
        created_at,
        updated_at,
        updated_by
      FROM marketplace_accounts
      ${includeInactive ? '' : "WHERE is_active = true OR (marketplace = 'myntra' AND account_id IN ('myntra_vb', 'myntra_ej'))"}
      ORDER BY
        CASE 
          WHEN marketplace = 'flipkart' THEN 1
          WHEN marketplace = 'amazon' THEN 2
          WHEN marketplace = 'myntra' AND account_id = 'myntra_vb' THEN 3
          WHEN marketplace = 'myntra' AND account_id = 'myntra_ej' THEN 4
          WHEN marketplace = 'ajio' THEN 5
          WHEN marketplace = 'meesho' THEN 6
          WHEN marketplace = 'cocoblu' THEN 7
          WHEN marketplace = 'shopify' THEN 8
          ELSE 9
        END,
        id ASC
    `);

    const sanitized = rows.map(r => ({
      id: r.id,
      marketplace: r.marketplace,
      account_id: r.account_id,
      display_name: r.display_name,
      seller_id: r.seller_id,
      login_id: r.login_id || '',
      has_password: Boolean(r.password_encrypted),
      password_masked: maskCredential(r.password_encrypted),
      portal_url: r.portal_url || DEFAULT_MARKETPLACE_METADATA[r.marketplace]?.portal_url || '',
      logo_url: r.logo_url || DEFAULT_MARKETPLACE_METADATA[r.marketplace]?.logo_url || '',
      auth_type: r.auth_type || 'password',
      metadata: r.metadata || {},
      is_active: r.is_active,
      created_at: r.created_at,
      updated_at: r.updated_at,
      updated_by: r.updated_by,
    }));

    return res.json({ accounts: sanitized });
  } catch (err) {
    console.error('[marketplace-accounts] fetch error:', err);
    return res.status(500).json({ error: 'Failed to retrieve marketplace accounts' });
  }
});

/**
 * GET /api/marketplace-accounts/:id/reveal
 * 
 * Reveals the decrypted password for an account (Operator or Admin only).
 */
router.get('/:id/reveal', requireRole('operator', 'admin'), async (req, res) => {
  if (!isAccountId(req.params.id)) return res.status(400).json({ error: 'Marketplace account id must be a positive whole number' });
  try {
    const pool = getPool();
    const { rows } = await pool.query(
      `SELECT id, marketplace, account_id, login_id, password_encrypted FROM marketplace_accounts WHERE id = $1`,
      [req.params.id]
    );

    if (!rows.length) {
      return res.status(404).json({ error: 'Marketplace account not found' });
    }

    const acc = rows[0];
    const { plaintext: password, isCurrentKey } = decryptCredentialWithKeyInfo(acc.password_encrypted);

    if (acc.password_encrypted && password === null) {
      return res.status(500).json({ error: 'Failed to decrypt credential (corrupted payload or missing key in keyring)' });
    }

    // Opportunistic re-encryption if decrypted with a previous or legacy fallback key
    if (password && !isCurrentKey) {
      try {
        const reencrypted = encryptCredential(password);
        // Concurrency guard: update only if stored ciphertext has not been concurrently changed
        await pool.query(
          `UPDATE marketplace_accounts SET password_encrypted = $1, updated_at = NOW() WHERE id = $2 AND password_encrypted = $3`,
          [reencrypted, acc.id, acc.password_encrypted]
        );
      } catch (reencryptErr) {
        console.warn('[marketplace-accounts] opportunistic re-encryption failed:', reencryptErr.message);
      }
    }

    // Explicit audit log for password reveal since GET requests bypass mutation audit middleware
    await writeAudit(req, {
      action: 'REVEAL_CREDENTIAL',
      entityType: 'marketplace_accounts',
      entityId: acc.id,
      details: {
        marketplace: acc.marketplace,
        account_id: acc.account_id,
        login_id: acc.login_id || '',
      },
    });

    return res.json({
      id: acc.id,
      marketplace: acc.marketplace,
      account_id: acc.account_id,
      login_id: acc.login_id || '',
      password: password || '',
    });
  } catch (err) {
    console.error('[marketplace-accounts] reveal error:', err);
    return res.status(500).json({ error: 'Failed to decrypt credential' });
  }
});

/**
 * POST /api/marketplace-accounts
 * 
 * Upserts a marketplace account and encrypts any provided password. Adding an
 * account always leaves it active (this restores a deactivated one); omitted
 * fields keep their stored values.
 * Strict Myntra Invariant:
 *   - only myntra_vb and myntra_ej exist under 'myntra'
 *   - myntra_vb: seller_id = '10708'
 *   - myntra_ej: seller_id = '45833'
 */
router.post('/', requireRole('operator', 'admin'), async (req, res) => {
  const {
    marketplace,
    account_id = 'default',
    display_name,
    seller_id,
    login_id,
    password,
    portal_url,
    logo_url,
    auth_type,
    metadata,
  } = req.body;

  if (!marketplace || typeof marketplace !== 'string') {
    return res.status(400).json({ error: 'Marketplace key is required' });
  }

  if (account_id != null && typeof account_id !== 'string') {
    return res.status(400).json({ error: 'Account id must be text' });
  }
  const cleanAccountId = account_id?.trim() || 'default';
  if (cleanAccountId.length > MAX_ACCOUNT_ID_LENGTH) {
    return res.status(400).json({ error: `Account id must be ${MAX_ACCOUNT_ID_LENGTH} characters or fewer` });
  }
  if (CONTROL_CHARS.test(cleanAccountId)) {
    return res.status(400).json({ error: 'Account id must not contain control characters' });
  }

  const cleanMarketplace = marketplace.trim().toLowerCase();
  if (!MARKETPLACE_SLUG.test(cleanMarketplace)) {
    return res.status(400).json({ error: 'Marketplace key must be 1-32 lower-case letters, digits or underscores' });
  }
  // No phantom 'myntra_vb' channel: Myntra is one marketplace with two accounts.
  if (cleanMarketplace.startsWith('myntra') && cleanMarketplace !== 'myntra') {
    return res.status(400).json({ error: "Myntra accounts belong to marketplace 'myntra'" });
  }
  if (cleanMarketplace === 'shopsy') {
    return res.status(400).json({ error: "Shopsy is a selling framework of Flipkart: add the seller account under marketplace 'flipkart'" });
  }
  if (cleanMarketplace === 'myntra' && !MYNTRA_ACCOUNTS.has(cleanAccountId)) {
    return res.status(400).json({ error: 'Myntra accepts only the myntra_vb and myntra_ej accounts' });
  }
  if (display_name != null && typeof display_name !== 'string') {
    return res.status(400).json({ error: 'Display name must be text' });
  }
  // Blank or omitted: a new row takes the marketplace name, an existing row keeps its own.
  const cleanDisplayName = display_name?.trim() || null;

  // Enforce Myntra dual-account separation invariant
  let finalSellerId = seller_id ? String(seller_id).trim() : null;
  if (cleanMarketplace === 'myntra') {
    if (cleanAccountId === 'myntra_vb') {
      finalSellerId = '10708';
    } else if (cleanAccountId === 'myntra_ej') {
      finalSellerId = '45833';
    }
  }

  const encryptedPassword = password ? encryptCredential(password) : null;
  const defaults = DEFAULT_MARKETPLACE_METADATA[cleanMarketplace] || {};
  const updatedBy = req.user?.username || req.user?.email || 'admin';

  try {
    const pool = getPool();
    // The defaults ($12-$14) only fill a new row, so re-adding an account never
    // wipes a custom name, portal URL or logo.
    const { rows } = await pool.query(
      `INSERT INTO marketplace_accounts (
        marketplace, account_id, display_name, seller_id, login_id,
        password_encrypted, portal_url, logo_url, auth_type, metadata,
        is_active, updated_at, updated_by
      )
      VALUES ($1, $2, COALESCE($3, $14), $4, $5, $6, COALESCE($7, $12), COALESCE($8, $13), COALESCE($9, 'password'), COALESCE($10::jsonb, '{}'::jsonb), true, NOW(), $11)
      ON CONFLICT (marketplace, account_id)
      DO UPDATE SET
        display_name = COALESCE($3, marketplace_accounts.display_name),
        seller_id = COALESCE(EXCLUDED.seller_id, marketplace_accounts.seller_id),
        login_id = COALESCE(EXCLUDED.login_id, marketplace_accounts.login_id),
        password_encrypted = CASE WHEN EXCLUDED.password_encrypted IS NOT NULL THEN EXCLUDED.password_encrypted ELSE marketplace_accounts.password_encrypted END,
        portal_url = COALESCE($7, marketplace_accounts.portal_url),
        logo_url = COALESCE($8, marketplace_accounts.logo_url),
        auth_type = COALESCE($9, marketplace_accounts.auth_type),
        metadata = COALESCE($10::jsonb, marketplace_accounts.metadata),
        is_active = true,
        updated_at = NOW(),
        updated_by = EXCLUDED.updated_by
      RETURNING id, marketplace, account_id, display_name, seller_id, login_id, portal_url, logo_url, auth_type, is_active, updated_at`,
      [
        cleanMarketplace,
        cleanAccountId,
        cleanDisplayName,
        finalSellerId,
        login_id ? String(login_id).trim() : null,
        encryptedPassword,
        portal_url || null,
        logo_url || null,
        auth_type || null,
        metadata == null ? null : JSON.stringify(metadata),
        updatedBy,
        defaults.portal_url || null,
        defaults.logo_url || null,
        defaults.display_name || cleanMarketplace,
      ]
    );

    return res.status(200).json({
      success: true,
      account: rows[0],
      message: `Account ${rows[0]?.display_name || cleanAccountId} configured successfully`,
    });
  } catch (err) {
    console.error('[marketplace-accounts] upsert error:', err);
    return res.status(500).json({ error: 'Failed to save marketplace credentials' });
  }
});

/**
 * PUT /api/marketplace-accounts/:id
 * 
 * Updates credentials and settings for an existing account.
 */
router.put('/:id', requireRole('operator', 'admin'), async (req, res) => {
  const { id } = req.params;
  const {
    display_name,
    seller_id,
    login_id,
    password,
    portal_url,
    logo_url,
    auth_type,
    metadata,
  } = req.body;
  // is_active is not accepted here: only DELETE (admin) deactivates an account.
  if (!isAccountId(id)) {
    return res.status(400).json({ error: 'Marketplace account id must be a positive whole number' });
  }
  if (display_name !== undefined && !String(display_name ?? '').trim()) {
    return res.status(400).json({ error: 'Display name is required' });
  }

  try {
    const pool = getPool();
    const existing = await pool.query('SELECT * FROM marketplace_accounts WHERE id = $1', [id]);
    if (!existing.rows.length) {
      return res.status(404).json({ error: 'Marketplace account not found' });
    }

    const current = existing.rows[0];
    const cleanDisplayName = display_name !== undefined ? String(display_name).trim() : current.display_name;

    let finalSellerId = seller_id !== undefined ? String(seller_id).trim() : current.seller_id;
    if (current.marketplace === 'myntra') {
      if (current.account_id === 'myntra_vb') finalSellerId = '10708';
      if (current.account_id === 'myntra_ej') finalSellerId = '45833';
    }

    let finalPasswordEncrypted = current.password_encrypted;
    if (password !== undefined && password !== null) {
      if (password === '') {
        finalPasswordEncrypted = null;
      } else {
        finalPasswordEncrypted = encryptCredential(password);
      }
    }

    const updatedBy = req.user?.username || req.user?.email || 'admin';

    const { rows } = await pool.query(
      `UPDATE marketplace_accounts
       SET
         display_name = $1,
         seller_id = $2,
         login_id = $3,
         password_encrypted = $4,
         portal_url = $5,
         logo_url = $6,
         auth_type = $7,
         metadata = $8,
         updated_at = NOW(),
         updated_by = $9
       WHERE id = $10
       RETURNING id, marketplace, account_id, display_name, seller_id, login_id, portal_url, logo_url, auth_type, is_active, updated_at`,
      [
        cleanDisplayName,
        finalSellerId,
        login_id !== undefined ? String(login_id).trim() : current.login_id,
        finalPasswordEncrypted,
        portal_url !== undefined ? String(portal_url).trim() : current.portal_url,
        logo_url !== undefined ? String(logo_url).trim() : current.logo_url,
        auth_type !== undefined ? auth_type : current.auth_type,
        metadata !== undefined ? JSON.stringify(metadata) : current.metadata,
        updatedBy,
        id,
      ]
    );

    return res.json({
      success: true,
      account: rows[0],
      message: 'Marketplace credentials updated successfully',
    });
  } catch (err) {
    console.error('[marketplace-accounts] update error:', err);
    return res.status(500).json({ error: 'Failed to update marketplace account' });
  }
});

/**
 * DELETE /api/marketplace-accounts/:id
 * 
 * Soft-deactivates an account (Admin only). The row, its stored credentials
 * and its rate card / order data are kept; POST restores it.
 */
router.delete('/:id', requireAdmin, async (req, res) => {
  const { id } = req.params;
  if (!isAccountId(id)) {
    return res.status(400).json({ error: 'Marketplace account id must be a positive whole number' });
  }
  try {
    const pool = getPool();
    const { rows } = await pool.query(
      'SELECT id, marketplace, account_id FROM marketplace_accounts WHERE id = $1',
      [id]
    );
    if (!rows.length) {
      return res.status(404).json({ error: 'Marketplace account not found' });
    }
    if (isProtectedAccount(rows[0])) {
      return res.status(409).json({ error: 'Default and Myntra VB/EJ accounts cannot be deactivated' });
    }
    const updatedBy = req.user?.username || req.user?.email || 'admin';
    await pool.query(
      `UPDATE marketplace_accounts SET is_active = false, updated_at = NOW(), updated_by = $1 WHERE id = $2`,
      [updatedBy, id]
    );
    return res.json({ success: true, message: 'Account deactivated' });
  } catch (err) {
    console.error('[marketplace-accounts] delete error:', err);
    return res.status(500).json({ error: 'Failed to deactivate account' });
  }
});

export default router;
