import type { Operation } from '@trpc/client';
import type { TRPCResponseMessage } from '@trpc/server/rpc';

export type ETRPCRequest =
  | { method: 'request'; operation: Omit<Operation, 'signal'> }
  | { method: 'subscription.stop'; id: number }
  | { method: 'request.abort'; id: number };

export interface RendererGlobalElectronTRPC {
  sendMessage: (args: ETRPCRequest) => void;
  onMessage: (callback: (args: TRPCResponseMessage) => void) => (() => void) | void;
}
