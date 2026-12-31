import { Router } from 'express';
import { getPool } from '../db/index.js';
import { createApiKey, listApiKeys, revokeApiKey, setApiKeyLimit } from '../services/apiKeys.js';
import { requireFeatureReady } from '../services/featureReadiness.js';
import { sendApiError } from '../utils/apiError.js';
import { requireAdmin } from '../utils/authMiddleware.js';

const router = Router();

router.use(requireAdmin, requireFeatureReady('api-keys'), (_req, res, next) => {
  res.setHeader('Cache-Control', 'no-store');
  next();
});

router.get('/', async (_req, res) => {
  try {
    res.json({ keys: await listApiKeys(getPool()) });
  } catch (err) { sendApiError(res, err); }
});

router.post('/', async (req, res) => {
  try {
    res.status(201).json(await createApiKey(getPool(), req.body, req.user.email));
  } catch (err) { sendApiError(res, err); }
});

const KEY_ID = /^[1-9]\d{0,8}$/;
const answer = (res, key) => (key ? res.json(key) : res.status(404).json({ error: 'There is no API key with that id.' }));
router.param('id', (_req, res, next, id) => (KEY_ID.test(id) ? next() : res.status(400).json({ error: 'Key id must be a positive whole number.' })));

// Only the limit can change: a different role or expiry needs a new key.
router.patch('/:id', async (req, res) => {
  try {
    answer(res, await setApiKeyLimit(getPool(), req.params.id, req.body?.requestsPerMinute));
  } catch (err) { sendApiError(res, err); }
});

// Revokes; the row stays so the audit log's "API key #n" can always be traced to a name and a creator.
router.delete('/:id', async (req, res) => {
  try {
    answer(res, await revokeApiKey(getPool(), req.params.id, req.user.email));
  } catch (err) { sendApiError(res, err); }
});

export default router;
