// Deprecated alias: POST /api/upload/meesho-settlement is the Payment workbook importer of the old Uploads page.
// It now creates the same background job as POST /api/upload/meesho/payment (same 202 response); the old synchronous
// DELETE-and-reinsert importer is gone. Use /api/upload/meesho/* (routes/meeshoImport.js) in new code.
import express from 'express';
import { meeshoUploadHandlers } from './meeshoImport.js';

const router = express.Router();
const [guard, upload, handler] = meeshoUploadHandlers('payment');
router.post('/', guard, upload, (req, res) => {
  res.set('Deprecation', 'true');
  return handler(req, res);
});

export default router;
