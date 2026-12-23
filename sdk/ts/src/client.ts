// HTTP + WebSocket client for the Striker API v1 (docs/api.md).
import { signCancel, type Signer } from './order.js';
import type { Book, ClientMessage, Info, Order, ServerMessage } from './types.js';

export class StrikerError extends Error {
  constructor(readonly code: string, message: string, readonly status?: number) {
    super(`${code}: ${message}`);
    this.name = 'StrikerError';
  }
}

export class StrikerClient {
  readonly base: string;
  constructor(base: string) {
    this.base = base.replace(/\/+$/, '');
  }

  private async request<T>(
    method: string,
    path: string,
    body?: unknown,
    headers: Record<string, string> = {},
  ): Promise<T> {
    const res = await fetch(`${this.base}${path}`, {
      method,
      headers: { ...(body === undefined ? {} : { 'content-type': 'application/json' }), ...headers },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    const text = await res.text();
    const json = text ? JSON.parse(text) : undefined;
    if (!res.ok) throw new StrikerError(json?.error?.code ?? 'http_error', json?.error?.message ?? text, res.status);
    return json as T;
  }

  info() {
    return this.request<Info>('GET', '/v1/info');
  }
  book(base: string, quote: string) {
    return this.request<Book>('GET', `/v1/book?base=${encodeURIComponent(base)}&quote=${encodeURIComponent(quote)}`);
  }
  async placeOrder(order: Order) {
    return (await this.request<{ orderId: string }>('POST', '/v1/orders', order)).orderId;
  }
  async cancel(orderId: string, signer: Pick<Signer, 'xOnlyPublicKey' | 'signMessage'>) {
    await this.request('DELETE', `/v1/orders/${encodeURIComponent(orderId)}`, undefined, {
      'Striker-Signature': await signCancel(orderId, signer),
    });
  }

  /** Opens the WebSocket (`/v1/ws`); resolves once connected. */
  connect(onMessage: (m: ServerMessage) => void): Promise<{ send(m: ClientMessage): void; close(): void }> {
    const ws = new WebSocket(`${this.base.replace(/^http/, 'ws')}/v1/ws`);
    return new Promise((resolve, reject) => {
      ws.onopen = () => resolve({ send: m => ws.send(JSON.stringify(m)), close: () => ws.close() });
      ws.onerror = () => reject(new StrikerError('ws_error', `cannot connect to ${this.base}/v1/ws`));
      ws.onmessage = e => onMessage(JSON.parse(String(e.data)) as ServerMessage);
    });
  }
}
