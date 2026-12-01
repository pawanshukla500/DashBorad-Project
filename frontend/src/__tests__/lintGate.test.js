import path from 'path';
import { fileURLToPath } from 'url';
import { ESLint } from 'eslint';
import { describe, expect, it } from 'vitest';

// Regression test for the Rate Cards crash: a JSX file that references an
// undeclared variable must fail the lint gate that `npm run build` runs.
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const eslint = new ESLint({ cwd: root });

async function ruleIds(code) {
  const [result] = await eslint.lintText(code, { filePath: path.join(root, 'src/pages/__fixture__.jsx') });
  return result.messages.map(m => m.ruleId);
}

// The first lintText call loads ESLint, its plugins and the config; on a busy
// machine that alone can exceed vitest's 5 s default.
describe('frontend lint gate', { timeout: 30_000 }, () => {
  it('fails on an undeclared variable used inside JSX', async () => {
    const code = "export default function P({ c }) { return <button className={colorBgMap[c]} />; }\n";
    expect(await ruleIds(code)).toContain('no-undef');
  });

  it('fails on an undeclared component', async () => {
    const code = 'export default function P() { return <UploadProgress />; }\n';
    expect(await ruleIds(code)).toContain('react/jsx-no-undef');
  });

  it('passes declared code', async () => {
    const code = "const map = { a: 'x' };\nexport default function P({ c }) { return <button className={map[c]} />; }\n";
    expect(await ruleIds(code)).toEqual([]);
  });
});
