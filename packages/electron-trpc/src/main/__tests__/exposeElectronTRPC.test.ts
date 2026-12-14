import { beforeEach, describe, expect, test, vi } from 'vitest';
import { EventEmitter } from 'events';
import { ELECTRON_TRPC_CHANNEL } from '../../constants';
import type { RendererGlobalElectronTRPC } from '../../types';

const ipcRendererEmitter = new EventEmitter();
const sendMock = vi.fn();
const exposeInMainWorldMock = vi.fn();

vi.mock('electron', () => ({
  ipcRenderer: {
    send: (...args: unknown[]) => sendMock(...args),
    on: (channel: string, listener: (...args: unknown[]) => void) => {
      ipcRendererEmitter.on(channel, listener);
      return ipcRendererEmitter;
    },
    removeListener: (channel: string, listener: (...args: unknown[]) => void) => {
      ipcRendererEmitter.removeListener(channel, listener);
      return ipcRendererEmitter;
    },
  },
  contextBridge: {
    exposeInMainWorld: (...args: unknown[]) => exposeInMainWorldMock(...args),
  },
}));

import { exposeElectronTRPC } from '../exposeElectronTRPC';

describe('exposeElectronTRPC', () => {
  beforeEach(() => {
    ipcRendererEmitter.removeAllListeners();
    sendMock.mockClear();
    exposeInMainWorldMock.mockClear();
  });

  test('exposes electronTRPC bridge with removable onMessage listener', () => {
    exposeElectronTRPC();

    expect(exposeInMainWorldMock).toHaveBeenCalledOnce();
    const [key, api] = exposeInMainWorldMock.mock.calls[0] as [string, RendererGlobalElectronTRPC];
    expect(key).toBe('electronTRPC');

    api.sendMessage({ method: 'subscription.stop', id: 42 });
    expect(sendMock).toHaveBeenCalledWith(ELECTRON_TRPC_CHANNEL, {
      method: 'subscription.stop',
      id: 42,
    });

    const callback = vi.fn();
    const unsubscribe = api.onMessage(callback);
    expect(typeof unsubscribe).toBe('function');
    expect(ipcRendererEmitter.listenerCount(ELECTRON_TRPC_CHANNEL)).toBe(1);

    ipcRendererEmitter.emit(
      ELECTRON_TRPC_CHANNEL,
      { sender: {} },
      {
        id: 1,
        result: { type: 'data', data: 'hello' },
      }
    );
    expect(callback).toHaveBeenCalledOnce();
    expect(callback).toHaveBeenCalledWith({
      id: 1,
      result: { type: 'data', data: 'hello' },
    });

    unsubscribe!();
    expect(ipcRendererEmitter.listenerCount(ELECTRON_TRPC_CHANNEL)).toBe(0);

    ipcRendererEmitter.emit(
      ELECTRON_TRPC_CHANNEL,
      { sender: {} },
      {
        id: 2,
        result: { type: 'data', data: 'after-unsub' },
      }
    );
    expect(callback).toHaveBeenCalledOnce();
  });
});
