// @vitest-environment jsdom
import { cleanup, render, screen } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, describe, expect, it, vi } from 'vitest';

const session = vi.hoisted(() => ({ filters: { marketplace: 'all' } }));
vi.mock('../api/client', () => ({ fetchCashFlow: () => Promise.resolve({}) }));
vi.mock('../context/FilterContext', () => ({ useFilters: () => ({ filters: session.filters, refreshKey: 0 }) }));

const { default: CashFlowPage } = await import('../pages/CashFlowPage');

afterEach(cleanup);

describe('Cash Flow settlement cycle card', () => {
  // The FilterBar marketplace id is internal (myntra_vb); the card shows its display name.
  it.each([
    ['myntra_vb', 'expected for Myntra (VB)'],
    ['flipkart', 'expected for Flipkart'],
    ['all', 'expected for all platforms'],
  ])('names %s by its display name', async (marketplace, text) => {
    session.filters = { marketplace };
    render(
      <MemoryRouter useTransitions={false}>
        <CashFlowPage />
      </MemoryRouter>,
    );
    expect(await screen.findByText(text)).toBeTruthy();
  });
});
