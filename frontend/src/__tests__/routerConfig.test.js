import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import { describe, expect, it } from 'vitest';

// react-router 7 defaults to startTransition-wrapped navigation, which keeps
// the previous lazy page (and its sidebar/tab state) on screen until the next
// chunk loads and wipes values typed into URL-backed inputs. The app relies on
// v6's synchronous updates, so the root router must opt out explicitly.
const here = path.dirname(fileURLToPath(import.meta.url));
const main = fs.readFileSync(path.join(here, '..', 'main.jsx'), 'utf8');

describe('root router configuration', () => {
  it('renders BrowserRouter with useTransitions={false}', () => {
    expect(main).toMatch(/<BrowserRouter\s+useTransitions=\{false\}\s*>/);
  });
});
