import fs from 'fs';
import { describe, expect, it } from 'vitest';

const healthRoute = fs.readFileSync(new URL('../routes/uploadHealth.js', import.meta.url), 'utf8');
const uploadPage = fs.readFileSync(new URL('../../frontend/src/pages/UploadPage.jsx', import.meta.url), 'utf8');

const keyLabels = source => [...source.matchAll(/\{\s*key:\s*'([^']+)',\s*label:\s*'([^']+)'/g)].map(m => [m[1], m[2]]);

describe('Uploads recon checklist labels', () => {
  it('name each step exactly as its Uploads dataset button does', () => {
    const dataTypes = uploadPage.slice(uploadPage.indexOf('const DATA_TYPES = ['), uploadPage.indexOf('\n];', uploadPage.indexOf('const DATA_TYPES = [')));
    const buttonLabel = Object.fromEntries(keyLabels(dataTypes));
    // The Meesho helper returns its own checklist first in the file; the Amazon / Flipkart pin is the GET handler's.
    const handler = healthRoute.slice(healthRoute.indexOf("router.get('/linkage-health'"));
    const checklist = keyLabels(handler.slice(handler.indexOf('checklist:')));
    expect(checklist.map(([key]) => key)).toEqual([
      'amazon-sale-orders', 'amazon-fba-returns', 'amazon-flex-returns', 'amazon-settlement',
      'orders', 'returns', 'fk-settlement',
    ]);
    for (const [key, label] of checklist) expect(`${key}: ${label}`).toBe(`${key}: ${buttonLabel[key]}`);
  });
});
