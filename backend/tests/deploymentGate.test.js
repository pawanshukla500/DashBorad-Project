import fs from 'node:fs';
import { describe, expect, it } from 'vitest';

const workflow = fs.readFileSync(new URL('../../.github/workflows/deploy-hostinger.yml', import.meta.url), 'utf8');

describe('production deployment gate', () => {
  it('deploys master after CI on a push or a manual dispatch, and never from a pull request', () => {
    expect(workflow).toContain('push:');
    expect(workflow).toContain('branches: [master]');
    expect(workflow).toContain("if: github.ref == 'refs/heads/master' && (github.event_name == 'push' || github.event_name == 'workflow_dispatch')");
    expect(workflow).not.toMatch(/if:.*pull_request/);
  });

  it('refuses a deploy that would write empty Amazon SP-API credentials', () => {
    expect(workflow).toContain('LWA_CLIENT_ID, LWA_CLIENT_SECRET and SP_API_REFRESH_TOKEN must be set.');
    expect(workflow).toContain('LWA_CLIENT_ID=${LWA_CLIENT_ID}');
  });
});
