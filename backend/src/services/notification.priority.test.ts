/**
 * Push priority and the order number in customer titles (2026-12-10).
 * Expo sends Android pushes at "normal" priority unless told otherwise, and
 * FCM may hold those back while the phone is idle, so an order could reach a
 * shop or rider late. Every push now asks for "high". Customer order pushes
 * carry the order's number so two orders cannot be confused.
 */
import { describe, it, expect, vi, afterEach } from 'vitest';
import { notificationService, customerOrderTitle, EXPO_PUSH_PRIORITY } from './notification.service.js';

function stubExpo() {
  const bodies: unknown[] = [];
  vi.stubGlobal('fetch', vi.fn(async (_url: string | URL, init?: RequestInit) => {
    const parsed = JSON.parse(String(init?.body));
    bodies.push(parsed);
    const tickets = (Array.isArray(parsed) ? parsed : [parsed]).map((_m, i) => ({ status: 'ok', id: `t${i}` }));
    return new Response(JSON.stringify({ data: Array.isArray(parsed) ? tickets : tickets[0] }), {
      status: 200, headers: { 'Content-Type': 'application/json' },
    });
  }));
  return bodies;
}

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('push priority', () => {
  it('is high', () => {
    expect(EXPO_PUSH_PRIORITY).toBe('high');
  });

  it('a single push asks for high priority on the order channel', async () => {
    const bodies = stubExpo();
    await notificationService.sendExpoPush('ExponentPushToken[a]', 'New order', 'body', { type: 'new_order' });
    expect(bodies).toHaveLength(1);
    expect(bodies[0]).toMatchObject({ to: 'ExponentPushToken[a]', priority: 'high', channelId: 'orders_v2' });
  });

  it('every message of a batch asks for high priority', async () => {
    const bodies = stubExpo();
    await notificationService.sendExpoPushBatch(
      [{ token: 'ExponentPushToken[a]' }, { token: 'ExponentPushToken[b]' }],
      'Offer', 'body', { type: 'new_order' },
    );
    const messages = bodies[0] as { priority?: string }[];
    expect(messages).toHaveLength(2);
    expect(messages.every((m) => m.priority === 'high')).toBe(true);
  });
});

describe('customerOrderTitle', () => {
  it('adds the order number', () => {
    expect(customerOrderTitle('Order Cancelled', 'NN1234')).toBe('Order Cancelled · #NN1234');
  });

  it('leaves the title alone with no order number', () => {
    expect(customerOrderTitle('Order Cancelled', null)).toBe('Order Cancelled');
    expect(customerOrderTitle('Order Cancelled', undefined)).toBe('Order Cancelled');
    expect(customerOrderTitle('Order Cancelled', '  ')).toBe('Order Cancelled');
  });
});
