import { describe, expect, it } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

// A test file that reads the PostgreSQL URL is skipped, without failing, in any job that does not run it.
// The PostgreSQL job in CI lists the files it runs; every such file must be listed, directly or through an
// import from a listed file, so no real-PostgreSQL test can be skipped in CI unnoticed.
const testsDir = path.dirname(fileURLToPath(import.meta.url));
const workflowPath = path.join(testsDir, '..', '..', '.github', 'workflows', 'ratecard-desktop-release.yml');
const URL_READ = ['process', 'env', 'RATECARD_TEST_DATABASE_URL'].join('.');

describe('PostgreSQL test files run in the CI PostgreSQL job', () => {
  it('lists every test file that reads the database URL, directly or through an import', () => {
    const workflow = fs.readFileSync(workflowPath, 'utf8');
    const line = workflow.split('\n').find(l => l.includes('npm test --prefix backend -- tests/'));
    expect(line, 'the PostgreSQL job must run its test files').toBeTruthy();
    const listed = [...line.matchAll(/tests\/([\w.-]+\.test\.js)/g)].map(m => m[1]);
    const sources = new Map(fs.readdirSync(testsDir)
      .filter(file => file.endsWith('.test.js'))
      .map(file => [file, fs.readFileSync(path.join(testsDir, file), 'utf8')]));
    const runsInCi = file => listed.includes(file)
      || listed.some(parent => (sources.get(parent) || '').includes(`'./${file}'`));
    const needsPostgres = [...sources].filter(([, text]) => text.includes(URL_READ)).map(([file]) => file);
    expect(needsPostgres.filter(file => !runsInCi(file))).toEqual([]);
  });
});
