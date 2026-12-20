import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const dataCenter = fs.readFileSync(
  new URL('../../frontend/src/pages/UploadPage.jsx', import.meta.url),
  'utf8',
);
const uploadLinks = fs.readFileSync(
  new URL('../../frontend/src/utils/uploadLinks.js', import.meta.url),
  'utf8',
);
const sorShell = fs.readFileSync(
  new URL('../../frontend/src/pages/Sor/SorPageShell.jsx', import.meta.url),
  'utf8',
);
const uploadRoutes = fs.readFileSync(new URL('../routes/upload.js', import.meta.url), 'utf8');
const frontendSrc = fileURLToPath(new URL('../../frontend/src/', import.meta.url));

const MARKETPLACE_IMPORTERS = /\b(uploadMpInvoices|uploadMyntraData|uploadDataFile|uploadFkSettlement|uploadAmazonSettlement|uploadMeeshoSettlement|uploadMeeshoFile)\b/;

function sourceFiles(dir) {
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap(entry => {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) return entry.name === '__tests__' || entry.name === 'api' ? [] : sourceFiles(full);
    return /\.jsx?$/.test(entry.name) ? [full] : [];
  });
}

describe('Data Center dataset choices', () => {
  it('keeps each marketplace limited to its supported upload flow', () => {
    expect(uploadLinks).toContain("flipkart: ['orders', 'returns', 'fk-settlement']");
    expect(uploadLinks).toContain("amazon: ['amazon-sale-orders', 'amazon-fba-returns', 'amazon-flex-returns', 'amazon-settlement']");
    expect(uploadLinks).toContain("meesho: ['orders', 'returns', 'meesho-settlement']");
    expect(uploadLinks).toContain("myntra: ['myntra-orders', 'myntra-returns', 'myntra-invoices']");
    expect(uploadLinks).toContain("ajio: ['mp-invoices']");
    // One allow-list: the Uploads page imports it instead of keeping a copy.
    expect(dataCenter).toContain("import { DATA_TYPE_KEYS_BY_MARKETPLACE } from '../utils/uploadLinks';");
    expect(dataCenter).not.toMatch(/const DATA_TYPE_KEYS_BY_MARKETPLACE\s*=/);
    expect(dataCenter).toContain('dataTypesForMarketplace(marketplace).map');
    expect(dataCenter).not.toContain('amazonOnly');
    expect(dataCenter).not.toContain('myntraOnly');
    expect(dataCenter).not.toContain('flipkartOnly');
    expect(dataCenter).not.toContain('hideOnAmazon');
  });

  it('is the only page that runs marketplace importers', () => {
    const callers = ['pages', 'components']
      .flatMap(dir => sourceFiles(path.join(frontendSrc, dir)))
      .filter(file => MARKETPLACE_IMPORTERS.test(fs.readFileSync(file, 'utf8')))
      .map(file => path.relative(frontendSrc, file).split(path.sep).join('/'));
    expect(callers).toEqual(['pages/UploadPage.jsx']);
    // SOR links its AJIO Invoice card to Uploads instead of importing the file.
    expect(sorShell).not.toContain('uploadMpInvoices');
  });

  it('only confirms an upload remark after the database row was updated', () => {
    expect(uploadRoutes).toContain('RETURNING id, remark');
    expect(uploadRoutes).toContain("Upload history entry was not found.");
    expect(dataCenter).toContain('await onSaved?.();');
    expect(dataCenter).toContain('The remark could not be saved. Please try again.');
  });
});
