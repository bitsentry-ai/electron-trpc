import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { EventEmitter } from 'events';
import * as trpc from '@trpc/server';
import { observable } from '@trpc/server/observable';
import type { BrowserWindow, IpcMainEvent } from 'electron';
import { ELECTRON_TRPC_CHANNEL } from '../../constants';
import type { ETRPCRequest } from '../../types';

const ipcMainEmitter = new EventEmitter();

vi.mock('electron', () => ({
  ipcMain: {
    on: (channel: string, listener: (...args: unknown[]) => void) => {
      ipcMainEmitter.on(channel, listener);
    },
    removeListener: (channel: string, listener: (...args: unknown[]) => void) => {
      ipcMainEmitter.removeListener(channel, listener);
    },
  },
}));

import { createIPCHandler } from '../createIPCHandler';

interface MockWebContents extends EventEmitter {
  id: number;
  destroyed: boolean;
  isDestroyed: () => boolean;
}

interface MockBrowserWindow {
  id: number;
  destroyed: boolean;
  webContents: MockWebContents;
  isDestroyed: () => boolean;
}

function createMockWindow(id: number, webContentsId = id): MockBrowserWindow {
  const webContents = Object.assign(new EventEmitter(), {
    id: webContentsId,
    destroyed: false,
    isDestroyed() {
      return this.destroyed;
    },
  });

  return {
    id,
    destroyed: false,
    webContents,
    isDestroyed() {
      return this.destroyed;
    },
  };
}

function createMockEvent(webContents: MockWebContents, routingId = 1) {
  const reply = vi.fn();
  const event = {
    reply,
    frameId: routingId,
    sender: webContents,
    senderFrame: {
      routingId,
      isDestroyed: () => false,
    },
  };

  return {
    event: event as unknown as IpcMainEvent,
    reply,
  };
}

describe('createIPCHandler', () => {
  beforeEach(() => {
    ipcMainEmitter.removeAllListeners();
  });

  afterEach(() => {
    ipcMainEmitter.removeAllListeners();
  });

  test('removes webContents listeners on detachWindow and prevents duplicates on re-attach', () => {
    const t = trpc.initTRPC.create();
    const router = t.router({ ping: t.procedure.query(() => 'pong') });
    const win = createMockWindow(1, 10);

    const handler = createIPCHandler({
      router,
      windows: [win as unknown as BrowserWindow],
    });

    expect(win.webContents.listenerCount('did-frame-navigate')).toBe(1);
    expect(win.webContents.listenerCount('destroyed')).toBe(1);
    expect(win.webContents.listenerCount('render-process-gone')).toBe(1);

    handler.attachWindow(win as unknown as BrowserWindow);
    expect(win.webContents.listenerCount('did-frame-navigate')).toBe(1);

    handler.detachWindow(win as unknown as BrowserWindow);
    expect(win.webContents.listenerCount('did-frame-navigate')).toBe(0);
    expect(win.webContents.listenerCount('destroyed')).toBe(0);
    expect(win.webContents.listenerCount('render-process-gone')).toBe(0);

    handler.attachWindow(win as unknown as BrowserWindow);
    expect(win.webContents.listenerCount('did-frame-navigate')).toBe(1);

    handler.dispose();
    expect(win.webContents.listenerCount('did-frame-navigate')).toBe(0);
    expect(ipcMainEmitter.listenerCount(ELECTRON_TRPC_CHANNEL)).toBe(0);

    handler.attachWindow(win as unknown as BrowserWindow);
    expect(win.webContents.listenerCount('did-frame-navigate')).toBe(0);
  });

  test('cancelled navigation (did-start-navigation only) does not drop in-flight queries or subscriptions', async () => {
    let resolveQuery!: (value: string) => void;
    const unsubscribed = vi.fn();
    const subscribed = vi.fn();

    const t = trpc.initTRPC.create();
    const router = t.router({
      slowMutation: t.procedure.mutation(
        () =>
          new Promise<string>((resolve) => {
            resolveQuery = resolve;
          })
      ),
      sub: t.procedure.subscription(() =>
        observable<string>(() => {
          subscribed();
          return unsubscribed;
        })
      ),
    });

    const win = createMockWindow(1, 5);
    const handler = createIPCHandler({
      router,
      windows: [win as unknown as BrowserWindow],
    });

    const { event, reply } = createMockEvent(win.webContents, 1);
    ipcMainEmitter.emit(ELECTRON_TRPC_CHANNEL, event, {
      method: 'request',
      operation: { id: 1, type: 'mutation', path: 'slowMutation', input: undefined, context: {} },
    } satisfies ETRPCRequest);
    ipcMainEmitter.emit(ELECTRON_TRPC_CHANNEL, event, {
      method: 'request',
      operation: { id: 2, type: 'subscription', path: 'sub', input: undefined, context: {} },
    } satisfies ETRPCRequest);

    await vi.waitFor(() => {
      expect(subscribed).toHaveBeenCalledOnce();
      expect(resolveQuery).toBeDefined();
    });

    // External link clicked and cancelled in will-navigate: did-start-navigation fires, did-frame-navigate does not.
    win.webContents.emit('did-start-navigation', {
      isSameDocument: false,
      frame: { routingId: 1 },
    });

    resolveQuery('completed-ok');

    await vi.waitFor(() => {
      expect(reply).toHaveBeenCalledWith(ELECTRON_TRPC_CHANNEL, {
        id: 1,
        result: { type: 'data', data: 'completed-ok' },
      });
    });
    expect(unsubscribed).not.toHaveBeenCalled();

    handler.dispose();
  });

  test('subframe did-frame-navigate in frame 1 does not unsubscribe frame 10, while main frame cleans up all frames', async () => {
    const subscribed: string[] = [];
    const unsubscribes: string[] = [];
    const t = trpc.initTRPC.create();
    const router = t.router({
      sub: t.procedure
        .input((v) => v as string)
        .subscription(({ input }) => {
          return observable<string>(() => {
            subscribed.push(input);
            return () => {
              unsubscribes.push(input);
            };
          });
        }),
    });

    const win = createMockWindow(1, 7);
    const handler = createIPCHandler({
      router,
      windows: [win as unknown as BrowserWindow],
    });

    const frame1 = createMockEvent(win.webContents, 1);
    const frame10 = createMockEvent(win.webContents, 10);

    const req1: ETRPCRequest = {
      method: 'request',
      operation: { id: 1, type: 'subscription', path: 'sub', input: 'frame-1', context: {} },
    };
    const req10: ETRPCRequest = {
      method: 'request',
      operation: { id: 1, type: 'subscription', path: 'sub', input: 'frame-10', context: {} },
    };

    ipcMainEmitter.emit(ELECTRON_TRPC_CHANNEL, frame1.event, req1);
    ipcMainEmitter.emit(ELECTRON_TRPC_CHANNEL, frame10.event, req10);
    await vi.waitFor(() => {
      expect(subscribed).toEqual(['frame-1', 'frame-10']);
    });

    // Subframe 1 navigates: must only clean up frame 1, not frame 10.
    win.webContents.emit('did-frame-navigate', {}, 'https://example.com', 200, 'OK', false, 1, 1);
    expect(unsubscribes).toEqual(['frame-1']);

    // Main frame navigates: must clean up remaining child frame 10 as well.
    win.webContents.emit('did-frame-navigate', {}, 'https://example.com', 200, 'OK', true, 1, 2);
    expect(unsubscribes).toEqual(['frame-1', 'frame-10']);

    handler.dispose();
  });

  test('cleans up subscriptions on render-process-gone and isolates throwing unsubscribe', async () => {
    const subscribed: string[] = [];
    const cleaned: string[] = [];
    const t = trpc.initTRPC.create();
    const router = t.router({
      sub: t.procedure
        .input((v) => v as string)
        .subscription(({ input }) => {
          return observable<string>(() => {
            subscribed.push(input);
            return () => {
              if (input === 'throws') {
                throw new Error('cleanup failed');
              }
              cleaned.push(input);
            };
          });
        }),
    });

    const win = createMockWindow(1, 20);
    const handler = createIPCHandler({
      router,
      windows: [win as unknown as BrowserWindow],
    });

    const { event } = createMockEvent(win.webContents, 2);
    ipcMainEmitter.emit(ELECTRON_TRPC_CHANNEL, event, {
      method: 'request',
      operation: { id: 1, type: 'subscription', path: 'sub', input: 'throws', context: {} },
    } satisfies ETRPCRequest);
    ipcMainEmitter.emit(ELECTRON_TRPC_CHANNEL, event, {
      method: 'request',
      operation: { id: 2, type: 'subscription', path: 'sub', input: 'healthy', context: {} },
    } satisfies ETRPCRequest);
    await vi.waitFor(() => {
      expect(subscribed).toEqual(['throws', 'healthy']);
    });

    expect(() => {
      win.webContents.emit('render-process-gone');
    }).not.toThrow();

    expect(cleaned).toEqual(['healthy']);
    handler.dispose();
  });

  test('cleans up subscriptions from unattached webContents when destroyed', async () => {
    const subscribed = vi.fn();
    const unsubscribed = vi.fn();
    const t = trpc.initTRPC.create();
    const router = t.router({
      sub: t.procedure.subscription(() =>
        observable<string>(() => {
          subscribed();
          return unsubscribed;
        })
      ),
    });

    const handler = createIPCHandler({ router });
    const unattachedWin = createMockWindow(2, 99);
    const { event } = createMockEvent(unattachedWin.webContents, 3);

    ipcMainEmitter.emit(ELECTRON_TRPC_CHANNEL, event, {
      method: 'request',
      operation: { id: 1, type: 'subscription', path: 'sub', input: undefined, context: {} },
    } satisfies ETRPCRequest);
    await vi.waitFor(() => {
      expect(subscribed).toHaveBeenCalledTimes(1);
    });

    unattachedWin.destroyed = true;
    unattachedWin.webContents.destroyed = true;
    unattachedWin.webContents.emit('destroyed');

    expect(unsubscribed).toHaveBeenCalledTimes(1);
    handler.dispose();
  });

  test('detachWindow handles attached destroyed window without webContentsId and rejects untracked destroyed window', () => {
    const t = trpc.initTRPC.create();
    const router = t.router({ ping: t.procedure.query(() => 'pong') });
    const attached = createMockWindow(1, 31);
    const untracked = createMockWindow(2, 32);

    const handler = createIPCHandler({
      router,
      windows: [attached as unknown as BrowserWindow],
    });

    attached.destroyed = true;
    attached.webContents.destroyed = true;
    expect(() => handler.detachWindow(attached as unknown as BrowserWindow)).not.toThrow();

    untracked.destroyed = true;
    untracked.webContents.destroyed = true;
    expect(() => handler.detachWindow(untracked as unknown as BrowserWindow)).toThrow(
      'webContentsId is required when calling detachWindow on a destroyed window'
    );

    handler.dispose();
  });

  test('supports synchronous createContext and disposes ipcMain listener', async () => {
    const t = trpc.initTRPC.context<{ user: string }>().create();
    const router = t.router({
      whoami: t.procedure.query(({ ctx }) => ctx.user),
    });

    const win = createMockWindow(1, 40);
    const handler = createIPCHandler({
      router,
      windows: [win as unknown as BrowserWindow],
      createContext: () => ({ user: 'oncall' }),
    });

    const { event, reply } = createMockEvent(win.webContents, 1);
    ipcMainEmitter.emit(ELECTRON_TRPC_CHANNEL, event, {
      method: 'request',
      operation: { id: 1, type: 'query', path: 'whoami', input: undefined, context: {} },
    } satisfies ETRPCRequest);

    await vi.waitFor(() => {
      expect(reply).toHaveBeenCalledOnce();
    });
    expect(reply).toHaveBeenCalledWith(ELECTRON_TRPC_CHANNEL, {
      id: 1,
      result: { type: 'data', data: 'oncall' },
    });

    handler.dispose();
    handler.dispose();
    expect(ipcMainEmitter.listenerCount(ELECTRON_TRPC_CHANNEL)).toBe(0);
  });
});
