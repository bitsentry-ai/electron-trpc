import type { AnyRouter, inferRouterContext } from '@trpc/server';
import { ipcMain } from 'electron';
import type { BrowserWindow, Event, IpcMainEvent, WebContents } from 'electron';
import type { Unsubscribable } from '@trpc/server/observable';
import { handleIPCMessage } from './handleIPCMessage';
import type { CreateContextOptions } from './types';
import { ELECTRON_TRPC_CHANNEL } from '../constants';
import type { ETRPCRequest } from '../types';

type Awaitable<T> = T | PromiseLike<T>;

const getInternalId = (event: IpcMainEvent, request: ETRPCRequest) => {
  const messageId = request.method === 'request' ? request.operation.id : request.id;
  const routingId = event.senderFrame?.routingId ?? event.frameId ?? -1;
  return `${event.sender.id}-${routingId}:${messageId}`;
};

class IPCHandler<TRouter extends AnyRouter> {
  #windows = new Map<BrowserWindow, number>();
  #webContentsCleanup = new Map<number, () => void>();
  #subscriptions = new Map<string, Unsubscribable>();
  #inFlightRequests = new Map<string, AbortController>();
  #ipcListener: (event: IpcMainEvent, request: ETRPCRequest) => void;
  #disposed = false;

  constructor({
    createContext,
    router,
    windows = [],
  }: {
    createContext?: (opts: CreateContextOptions) => Awaitable<inferRouterContext<TRouter>>;
    router: TRouter;
    windows?: BrowserWindow[];
  }) {
    for (const win of windows) {
      this.attachWindow(win);
    }

    this.#ipcListener = (event: IpcMainEvent, request: ETRPCRequest) => {
      if (request.method === 'request' && !event.sender.isDestroyed()) {
        this.#ensureWebContentsCleanup(event.sender);
      }

      void handleIPCMessage({
        router,
        createContext,
        internalId: getInternalId(event, request),
        event,
        message: request,
        subscriptions: this.#subscriptions,
        inFlight: this.#inFlightRequests,
      }).catch(() => {});
    };

    ipcMain.on(ELECTRON_TRPC_CHANNEL, this.#ipcListener);
  }

  attachWindow(win: BrowserWindow) {
    if (this.#disposed || this.#windows.has(win)) {
      return;
    }

    const webContentsId = win.webContents.id;
    this.#windows.set(win, webContentsId);
    this.#ensureWebContentsCleanup(win.webContents, win);
  }

  detachWindow(win: BrowserWindow, webContentsId?: number) {
    const trackedWebContentsId = this.#windows.get(win);

    if (win.isDestroyed() && webContentsId === undefined && trackedWebContentsId === undefined) {
      throw new Error('webContentsId is required when calling detachWindow on a destroyed window');
    }

    const resolvedWebContentsId = webContentsId ?? trackedWebContentsId ?? win.webContents.id;

    this.#windows.delete(win);
    this.#removeWebContentsCleanup(resolvedWebContentsId);
    this.#cleanUpForWebContents({ webContentsId: resolvedWebContentsId });
  }

  dispose() {
    if (this.#disposed) {
      return;
    }
    this.#disposed = true;

    ipcMain.removeListener(ELECTRON_TRPC_CHANNEL, this.#ipcListener);

    for (const cleanup of this.#webContentsCleanup.values()) {
      cleanup();
    }
    this.#webContentsCleanup.clear();
    this.#windows.clear();

    for (const [key, controller] of this.#inFlightRequests) {
      this.#inFlightRequests.delete(key);
      controller.abort();
    }

    for (const [key, sub] of this.#subscriptions) {
      this.#subscriptions.delete(key);
      try {
        sub.unsubscribe();
      } catch {
        // Continue tearing down remaining subscriptions.
      }
    }
  }

  #removeWebContentsCleanup(webContentsId: number) {
    const cleanup = this.#webContentsCleanup.get(webContentsId);
    if (!cleanup) {
      return;
    }
    this.#webContentsCleanup.delete(webContentsId);
    cleanup();
  }

  #cleanUpForWebContents({
    webContentsId,
    frameRoutingId,
  }: {
    webContentsId: number;
    frameRoutingId?: number;
  }) {
    const prefix =
      frameRoutingId === undefined ? `${webContentsId}-` : `${webContentsId}-${frameRoutingId}:`;

    for (const [key, controller] of this.#inFlightRequests) {
      if (key.startsWith(prefix)) {
        this.#inFlightRequests.delete(key);
        controller.abort();
      }
    }

    for (const [key, sub] of this.#subscriptions) {
      if (key.startsWith(prefix)) {
        this.#subscriptions.delete(key);
        try {
          sub.unsubscribe();
        } catch {
          // Isolate per-subscription teardown failures so sibling subscriptions still clean up.
        }
      }
    }
  }

  #ensureWebContentsCleanup(webContents: WebContents, win?: BrowserWindow) {
    const webContentsId = webContents.id;
    if (this.#webContentsCleanup.has(webContentsId)) {
      return;
    }

    const onFrameNavigate = (
      _event: Event,
      _url: string,
      _httpResponseCode: number,
      _httpStatusText: string,
      isMainFrame: boolean,
      _frameProcessId: number,
      frameRoutingId: number
    ) => {
      if (isMainFrame) {
        this.#cleanUpForWebContents({ webContentsId });
        return;
      }
      this.#cleanUpForWebContents({ webContentsId, frameRoutingId });
    };

    const onRenderProcessGone = () => {
      this.#cleanUpForWebContents({ webContentsId });
    };

    const onDestroyed = () => {
      this.#removeWebContentsCleanup(webContentsId);
      if (win) {
        this.#windows.delete(win);
      } else {
        for (const [trackedWin, trackedId] of this.#windows) {
          if (trackedId === webContentsId) {
            this.#windows.delete(trackedWin);
          }
        }
      }
      this.#cleanUpForWebContents({ webContentsId });
    };

    webContents.on('did-frame-navigate', onFrameNavigate);
    webContents.on('render-process-gone', onRenderProcessGone);
    webContents.once('destroyed', onDestroyed);

    this.#webContentsCleanup.set(webContentsId, () => {
      if (webContents.isDestroyed()) {
        return;
      }
      webContents.removeListener('did-frame-navigate', onFrameNavigate);
      webContents.removeListener('render-process-gone', onRenderProcessGone);
      webContents.removeListener('destroyed', onDestroyed);
    });
  }
}

export const createIPCHandler = <TRouter extends AnyRouter>({
  createContext,
  router,
  windows = [],
}: {
  createContext?: (opts: CreateContextOptions) => Awaitable<inferRouterContext<TRouter>>;
  router: TRouter;
  windows?: Electron.BrowserWindow[];
}) => {
  return new IPCHandler({ createContext, router, windows });
};
