// @vitest-environment jsdom
import { cleanup, render, screen } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, describe, expect, it, vi } from 'vitest';
import uploadPageSource from '../pages/UploadPage.jsx?raw';
import outstandingPageSource from '../pages/OutstandingPaymentsPage.jsx?raw';
import { DATA_TYPE_KEYS_BY_MARKETPLACE, uploadHref } from '../utils/uploadLinks';

const auth = vi.hoisted(() => ({ role: 'operator' }));
vi.mock('../context/AuthContext', () => ({ useAuth: () => ({ user: { role: auth.role, email: 'u@example.test' } }) }));

const { default: UploadLink } = await import('../components/UploadLink');
const { default: EmptyState } = await import('../components/EmptyState');
const appSources = import.meta.glob(['../pages/**/*.jsx', '../components/**/*.jsx'], { query: '?raw', import: 'default', eager: true });
const emptyStateBlocks = source => [...source.matchAll(/<EmptyState\b([\s\S]*?)\/>/g)].map(match => match[1]);

afterEach(cleanup);

describe('uploadHref', () => {
  it('opens Uploads for marketplaces that have an importer', () => {
    expect(uploadHref('ajio')).toBe('/upload?marketplace=ajio');
    expect(uploadHref('Meesho')).toBe('/upload?marketplace=meesho');
    expect(uploadHref('')).toBe('/upload');
  });

  it('sends Shopsy to the Flipkart uploader', () => {
    expect(uploadHref('shopsy')).toBe('/upload?marketplace=flipkart');
  });

  it('needs an explicit Myntra account and keeps the dataset', () => {
    expect(uploadHref('myntra', 'myntra_ej', 'myntra-invoices'))
      .toBe('/upload?marketplace=myntra&account=myntra_ej&dataset=myntra-invoices');
    expect(uploadHref('myntra', 'all')).toBeNull();
    expect(uploadHref('myntra')).toBeNull();
  });

  it('maps the FilterBar Myntra account ids to Myntra plus that account', () => {
    expect(uploadHref('myntra_vb')).toBe('/upload?marketplace=myntra&account=myntra_vb');
    expect(uploadHref('Myntra_EJ', undefined, 'myntra-invoices'))
      .toBe('/upload?marketplace=myntra&account=myntra_ej&dataset=myntra-invoices');
  });

  it('adds only datasets the marketplace allows and hides unknown marketplaces', () => {
    expect(uploadHref('meesho', undefined, 'bogus')).toBe('/upload?marketplace=meesho');
    expect(uploadHref('meesho', undefined, 'myntra-invoices')).toBe('/upload?marketplace=meesho');
    expect(uploadHref('jiomart')).toBeNull();
  });

  it.each(['constructor', 'toString', '__proto__', 'hasOwnProperty'])('treats the inherited name %s as unknown', name => {
    expect(uploadHref(name)).toBeNull();
    expect(uploadHref(name, undefined, 'orders')).toBeNull();
  });

  it('is the one allow-list the Uploads page uses', () => {
    expect(Object.isFrozen(DATA_TYPE_KEYS_BY_MARKETPLACE)).toBe(true);
    expect(uploadPageSource).toContain("import { DATA_TYPE_KEYS_BY_MARKETPLACE } from '../utils/uploadLinks';");
    expect(uploadPageSource).not.toMatch(/const DATA_TYPE_KEYS_BY_MARKETPLACE\s*=/);
  });
});

describe('UploadLink', () => {
  const renderLink = () => render(
    <MemoryRouter useTransitions={false}>
      <UploadLink marketplace="ajio" className="link">Open Uploads</UploadLink>
    </MemoryRouter>,
  );

  it.each(['viewer', 'analyst'])('is hidden from %s, who cannot open Uploads', role => {
    auth.role = role;
    renderLink();
    expect(screen.queryByRole('link')).toBeNull();
  });

  it.each(['operator', 'admin'])('links %s to the marketplace uploader', role => {
    auth.role = role;
    renderLink();
    const link = screen.getByRole('link', { name: 'Open Uploads' });
    expect(link.getAttribute('href')).toBe('/upload?marketplace=ajio');
    expect(link.getAttribute('class')).toBe('link');
  });

  it('keeps the Statements empty-state link for a Myntra account filter', () => {
    auth.role = 'operator';
    render(
      <MemoryRouter useTransitions={false}>
        <EmptyState marketplace="myntra_vb" message="No settlement data." />
      </MemoryRouter>,
    );
    expect(screen.getByRole('link', { name: /Open Uploads/ }).getAttribute('href'))
      .toBe('/upload?marketplace=myntra&account=myntra_vb');
  });

  it.each(['viewer', 'analyst'])('tells %s who can upload instead of a hint to a page they cannot open', role => {
    auth.role = role;
    render(
      <MemoryRouter useTransitions={false}>
        <EmptyState marketplace="flipkart" />
      </MemoryRouter>,
    );
    expect(screen.queryByRole('link')).toBeNull();
    expect(screen.getByRole('status').textContent).toContain('Ask an operator or admin to upload these files.');
    // The hint names the page by its sidebar name: there is no "Data Hub".
    expect(screen.getByRole('status').textContent).toContain('FK settlement report in Uploads.');
  });

  it('adds the hand-off to a page message that asks for an upload (Statements)', () => {
    auth.role = 'analyst';
    render(
      <MemoryRouter useTransitions={false}>
        <EmptyState marketplace="flipkart" message="Upload a marketplace settlement file in Uploads to see the statement." />
      </MemoryRouter>,
    );
    expect(screen.queryByRole('link')).toBeNull();
    expect(screen.getByRole('status').textContent)
      .toContain('Upload a marketplace settlement file in Uploads to see the statement. Ask an operator or admin to upload these files.');
  });

  it('keeps a hidden-link page (actionTo={null}) free of the hand-off', () => {
    auth.role = 'analyst';
    render(
      <MemoryRouter useTransitions={false}>
        <EmptyState marketplace="flipkart" message="Nothing to show." actionTo={null} />
      </MemoryRouter>,
    );
    expect(screen.getByRole('status').textContent).not.toContain('Ask an operator');
  });

  it('gives operators the upload hint and link without the hand-off sentence', () => {
    auth.role = 'operator';
    render(
      <MemoryRouter useTransitions={false}>
        <EmptyState marketplace="flipkart" />
      </MemoryRouter>,
    );
    expect(screen.getByRole('link', { name: /Open Uploads/ })).toBeTruthy();
    expect(screen.getByRole('status').textContent).not.toContain('Ask an operator');
  });

  it('renders nothing when Uploads has no importer for the marketplace', () => {
    auth.role = 'admin';
    render(
      <MemoryRouter useTransitions={false}>
        <UploadLink marketplace="jiomart">Open Uploads</UploadLink>
      </MemoryRouter>,
    );
    expect(screen.queryByRole('link')).toBeNull();
  });
});

describe('EmptyState callers', () => {
  it('pass only the props EmptyState reads, so no message is silently dropped', () => {
    const known = ['title', 'message', 'marketplace', 'uploadHint', 'actionTo', 'actionLabel'];
    const unknown = Object.entries(appSources).flatMap(([file, source]) => emptyStateBlocks(source)
      .flatMap(props => [...props.matchAll(/(?:^|\s)([A-Za-z]+)=(?=["{])/g)].map(match => match[1]))
      .filter(name => !known.includes(name))
      .map(name => `${file}: ${name}`));
    expect(unknown).toEqual([]);
  });

  it('send users to Uploads by its sidebar name, never the nonexistent "Data Hub"', () => {
    const offenders = Object.entries(appSources).filter(([, source]) => source.includes('Data Hub')).map(([file]) => file);
    expect(offenders).toEqual([]);
  });

  it('offers no Uploads link on Outstanding, whose empty lists mean settled or filtered out', () => {
    const blocks = emptyStateBlocks(outstandingPageSource);
    expect(blocks.length).toBeGreaterThan(0);
    for (const props of blocks) expect(props).toContain('actionTo={null}');
  });
});
