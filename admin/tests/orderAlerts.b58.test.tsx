// @vitest-environment jsdom
/**
 * B58: online stores and riders whose phone no order alert can reach are
 * marked in the panel (7 of 9 online stores on 26 Dec 2026, and nothing showed
 * it). B59: older "refund needed" notices on orders nobody paid for are shown
 * as what they are.
 *
 * Renders the real Stores and Delivery partners pages with the data stubbed.
 *
 *   npx vitest run --root admin tests
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { act, type ReactElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { MemoryRouter } from 'react-router-dom';
import { installFakeSupabase } from '../../backend/src/test/fakeSupabase';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const { client } = vi.hoisted(() => ({ client: {} as Record<string, unknown> }));
vi.mock('../src/services/supabase', () => ({ getAdminClient: () => client, supabase: client, supabaseAdmin: client }));
vi.mock('../src/services/secureAdminAuth', () => ({
  getCurrentAdmin: () => ({ id: 'a1', full_name: 'Test Admin', role: 'super_admin', status: 'active' }),
  hasPermission: () => false,
}));
// Node's own localStorage shadows jsdom's here and has no methods.
vi.mock('../src/services/adminSession', () => ({ getAdminToken: () => 'admin-token', getAdminDataRaw: () => null, getAdminTokenExpiry: () => null, ADMIN_SESSION_EVENT: 'x' }));
vi.mock('../src/services/adminService', () => ({ notifyAdminAction: vi.fn() }));

import StoresPage from '../src/pages/admin/StoresPage';
import DeliveryPage from '../src/pages/admin/DeliveryPage';
import { ToastProvider } from '../src/context/ToastContext';
import { ConfirmProvider } from '../src/context/ConfirmContext';
import { asShownNotification } from '../src/utils/notificationDisplay';

const person = (name: string, online: boolean) => ({
  id: name, user_id: name, name, phone: null, address: null, is_active: online, is_online: online, status: 'active',
  is_approved: true, created_at: '2026-12-01T00:00:00Z', deleted_at: null, approved_by: null,
});

let container: HTMLDivElement;
let root: Root;
let answer: () => Response;
const fetchMock = vi.fn(async (_url: string) => answer());

beforeEach(() => {
  vi.spyOn(console, 'error').mockImplementation(() => {});
  vi.stubGlobal('fetch', fetchMock);
  fetchMock.mockClear();
  const people = [person('Reachable', true), person('Silent online', true), person('Silent offline', false)];
  installFakeSupabase(client, (c) => ({ data: c.table === 'stores' || c.table === 'delivery_partners' ? people : [], error: null }));
  const channel: Record<string, unknown> = {};
  channel.on = () => channel;
  channel.subscribe = () => channel;
  client.channel = () => channel;
  client.removeChannel = () => {};
});
afterEach(async () => {
  await act(async () => root?.unmount());
  container?.remove();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

async function render(page: ReactElement) {
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
  await act(async () => {
    root.render(<MemoryRouter><ToastProvider><ConfirmProvider>{page}</ConfirmProvider></ToastProvider></MemoryRouter>);
  });
  await act(async () => { await new Promise((r) => setTimeout(r, 10)); });
}
const marked = () =>
  [...container.querySelectorAll('tbody tr')].filter((tr) => tr.textContent!.includes('No order alerts')).map((tr) => ['Reachable', 'Silent online', 'Silent offline'].find((n) => tr.textContent!.includes(n)));

describe.each([
  ['Stores', <StoresPage />, '/api/admin/stores/without-alerts'],
  ['Delivery partners', <DeliveryPage />, '/api/admin/riders/without-alerts'],
])('B58: %s page', (_name, page, url) => {
  it('marks exactly the ones no alert can reach', async () => {
    answer = () => Response.json({ ids: ['Silent online', 'Silent offline'] });
    await render(page);
    expect(fetchMock.mock.calls.some(([u]) => String(u).endsWith(url))).toBe(true);
    expect(marked().sort()).toEqual(['Silent offline', 'Silent online']);
  });

  it('marks nobody, and still lists everyone, when it could not be checked', async () => {
    answer = () => new Response('Not found', { status: 404 }); // a backend without the endpoint yet
    await render(page);
    expect(container.querySelectorAll('tbody tr')).toHaveLength(3);
    expect(marked()).toEqual([]);
  });
});

it('B58: the Stores page counts only online stores in its warning', async () => {
  answer = () => Response.json({ ids: ['Silent online', 'Silent offline'] });
  await render(<StoresPage />);
  expect(container.textContent).toContain("1 online store can't get order alerts");
});

describe('B59: older notices', () => {
  const old = (data: Record<string, unknown> | null, message = 'Cash on delivery') => ({ type: 'refund_required', title: 'Item unavailable — refund needed', message, data });

  it('a write-off nobody paid for no longer asks for a refund', () => {
    expect(asShownNotification(old({ refund_eligible: false, cod_bill_reduced: true }))).toMatchObject({ type: 'items_unavailable', title: 'Item unavailable — nothing to refund' });
    expect(asShownNotification(old({ refund_eligible: false, cod_bill_reduced: false }, 'the bill could NOT be reduced automatically')).title).toContain('rider must collect less');
  });

  it.each([
    ['owed', { refund_eligible: true, cod_bill_reduced: false }],
    ['a late payment that needs an admin', { refund_eligible: false, reason: 'payment_after_cancel' }],
    ['no data', null],
  ])('a real refund request is left alone (%s)', (_n, data) => {
    const row = old(data);
    expect(asShownNotification(row)).toBe(row);
  });
});
