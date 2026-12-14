import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

// A historical scrape runs for about 25 minutes, longer than a sign-in token lasts, so its result is
// reported with a sign-in verified after the scrape, as the scheduled run does.
const here = path.dirname(fileURLToPath(import.meta.url));
// Windows checkouts may use CRLF line endings.
const main = fs.readFileSync(path.join(here, '..', 'main.js'), 'utf8').replace(/\r\n/g, '\n');

test('a historical scrape verifies the sign-in before it reports the result', () => {
  assert.match(main, /const reportSession = await authorizeSession\(\)\.catch\(\(\) => null\);\n\s+if \(!reportSession\) throw new Error/);
  assert.match(main, /reportScheduledExtractionViaApi\(reportSession, \{\s*marketplaceCards: cards, error: null, localDate: item\.date/);
});
