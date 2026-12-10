/**
 * Lock-screen ring for new orders (2026-12-11). A push with a title is shown
 * by Android as a plain banner and never reaches the shopkeeper app, so the
 * full-screen ring on a locked phone depended on the app's own polling, which
 * Android pauses. A new order now also sends a data-only push first, which
 * the app's background task turns into the ringing lock-screen alert; the
 * usual banner follows as a fallback.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { supabaseAdmin } from '../config/database.js';
import { notificationService } from './notification.service.js';
import { installFakeSupabase, type Result } from '../test/fakeSupabase.js';

const ok = (data: unknown): Result => ({ data, error: null });
const TOKEN = 'ExponentPushToken[shop1]';

function stubExpo() {
  const bodies: Record<string, unknown>[] = [];
  vi.stubGlobal('fetch', vi.fn(async (_url: string | URL, init?: RequestInit) => {
    bodies.push(JSON.parse(String(init?.body)));
    return new Response(JSON.stringify({ data: { status: 'ok', id: 't' } }), {
      status: 200, headers: { 'Content-Type': 'application/json' },
    });
  }));
  return bodies;
}

beforeEach(() => {
  vi.spyOn(console, 'error').mockImplementation(() => {});
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

function fakeStore(prefs: Record<string, unknown> | null) {
  return installFakeSupabase(supabaseAdmin, (c) => {
    if (c.table === 'stores') return ok({ name: 'Alam Stores', expo_push_token: TOKEN, owner_id: 'u1' });
    if (c.table === 'app_users') return ok({ notification_preferences: prefs });
    return ok(null);
  });
}

describe('new order push to a shop', () => {
  it('sends a data-only push first, then the usual banner', async () => {
    fakeStore(null);
    const bodies = stubExpo();
    await notificationService.notifyShopkeeperNewOrder('s1', 'o1', 'NN1234');

    expect(bodies).toHaveLength(2);
    const [dataOnly, banner] = bodies;
    // Nothing Android would show by itself, so it goes to the app.
    expect(dataOnly).not.toHaveProperty('title');
    expect(dataOnly).not.toHaveProperty('body');
    expect(dataOnly).not.toHaveProperty('sound');
    expect(dataOnly).not.toHaveProperty('channelId');
    expect(dataOnly).toMatchObject({
      to: TOKEN,
      priority: 'high',
      data: { type: 'new_order', orderId: 'o1', storeId: 's1', title: 'New Order!' },
    });
    expect(String((dataOnly.data as { body: string }).body)).toContain('#NN1234');

    expect(banner).toMatchObject({ to: TOKEN, title: 'New Order!', channelId: 'orders_v2', priority: 'high', data: { type: 'new_order' } });
  });

  it('sends neither when the owner turned new-order notifications off', async () => {
    fakeStore({ newOrders: false });
    const bodies = stubExpo();
    await notificationService.notifyShopkeeperNewOrder('s1', 'o1', 'NN1234');
    expect(bodies).toHaveLength(0);
  });

  it('a data-only push is not sent to a token that is not an Expo token', async () => {
    const bodies = stubExpo();
    await notificationService.sendExpoDataPush('not-a-token', { type: 'new_order' });
    expect(bodies).toHaveLength(0);
  });
});
