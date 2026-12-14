import { contextBridge, ipcRenderer } from 'electron';
import type { IpcRendererEvent } from 'electron';
import type { TRPCResponseMessage } from '@trpc/server/rpc';
import { ELECTRON_TRPC_CHANNEL } from '../constants';
import type { RendererGlobalElectronTRPC } from '../types';

export const exposeElectronTRPC = () => {
  const electronTRPC: RendererGlobalElectronTRPC = {
    sendMessage: (operation) => ipcRenderer.send(ELECTRON_TRPC_CHANNEL, operation),
    onMessage: (callback) => {
      const listener = (_event: IpcRendererEvent, args: TRPCResponseMessage) => callback(args);
      ipcRenderer.on(ELECTRON_TRPC_CHANNEL, listener);
      return () => {
        ipcRenderer.removeListener(ELECTRON_TRPC_CHANNEL, listener);
      };
    },
  };
  contextBridge.exposeInMainWorld('electronTRPC', electronTRPC);
};
