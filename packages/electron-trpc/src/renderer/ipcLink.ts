import { TRPCClientError } from '@trpc/client';
import type { Operation, TRPCLink } from '@trpc/client';
import type { AnyRouter, inferRouterContext, ProcedureType } from '@trpc/server';
import type { TRPCResponseMessage } from '@trpc/server/rpc';
import { observable } from '@trpc/server/observable';
import type { RendererGlobalElectronTRPC } from '../types';
import { resolveTransformer, transformResult } from './utils';

type IPCCallbackResult<TRouter extends AnyRouter = AnyRouter> = TRPCResponseMessage<
  unknown,
  inferRouterContext<TRouter>
>;

interface IPCCallbacks<TRouter extends AnyRouter = AnyRouter> {
  next: (value: IPCCallbackResult<TRouter>) => void;
  complete: () => void;
}

interface PendingRequest {
  type: ProcedureType;
  callbacks: IPCCallbacks;
}

interface SharedDispatcher {
  pending: Map<number, PendingRequest>;
  clientCount: number;
  nextFallbackId: number;
}

const CLIENT_ID_STRIDE = 1_000_000_000;

const getElectronTRPC = () => {
  const electronTRPC = (globalThis as { electronTRPC?: RendererGlobalElectronTRPC }).electronTRPC;

  if (!electronTRPC) {
    throw new Error(
      'Could not find `electronTRPC` global. Check that `exposeElectronTRPC` has been called in your preload file.'
    );
  }

  return electronTRPC;
};

const sharedDispatchers = new WeakMap<RendererGlobalElectronTRPC['onMessage'], SharedDispatcher>();

function getOrCreateDispatcher(electronTRPC: RendererGlobalElectronTRPC): SharedDispatcher {
  const existing = sharedDispatchers.get(electronTRPC.onMessage);
  if (existing) {
    return existing;
  }

  const pending = new Map<number, PendingRequest>();
  electronTRPC.onMessage((response: TRPCResponseMessage) => {
    if (typeof response.id !== 'number') {
      return;
    }

    const request = pending.get(response.id);
    if (!request) {
      return;
    }

    const isStopped = 'result' in response && response.result.type === 'stopped';
    const isError = 'error' in response;
    if (request.type !== 'subscription' || isStopped || isError) {
      pending.delete(response.id);
    }

    request.callbacks.next(response);

    if (isStopped) {
      request.callbacks.complete();
    }
  });

  const dispatcher: SharedDispatcher = {
    pending,
    clientCount: 0,
    nextFallbackId: CLIENT_ID_STRIDE * 1000,
  };
  sharedDispatchers.set(electronTRPC.onMessage, dispatcher);
  return dispatcher;
}

function getAbortError(signal: AbortSignal): Error {
  const reason: unknown = signal.reason;
  if (reason instanceof Error) {
    return reason;
  }
  const error = new Error(typeof reason === 'string' ? reason : 'The operation was aborted.');
  error.name = 'AbortError';
  return error;
}

class IPCClient {
  #electronTRPC = getElectronTRPC();
  #dispatcher: SharedDispatcher;
  #idOffset: number;

  constructor() {
    this.#dispatcher = getOrCreateDispatcher(this.#electronTRPC);
    this.#idOffset = this.#dispatcher.clientCount * CLIENT_ID_STRIDE;
    this.#dispatcher.clientCount += 1;
  }

  #allocateWireId(opId: number): number {
    let wireId = this.#idOffset + opId;
    while (this.#dispatcher.pending.has(wireId)) {
      wireId = this.#dispatcher.nextFallbackId;
      this.#dispatcher.nextFallbackId += 1;
    }
    return wireId;
  }

  request(op: Omit<Operation, 'signal'>, callbacks: IPCCallbacks) {
    const { type } = op;
    const wireId = this.#allocateWireId(op.id);
    const wireOperation = wireId === op.id ? op : { ...op, id: wireId };

    this.#dispatcher.pending.set(wireId, { type, callbacks });

    try {
      this.#electronTRPC.sendMessage({ method: 'request', operation: wireOperation });
    } catch (cause) {
      this.#dispatcher.pending.delete(wireId);
      throw cause;
    }

    return (abort = false) => {
      const pending = this.#dispatcher.pending.get(wireId);
      if (!pending) {
        return;
      }

      this.#dispatcher.pending.delete(wireId);

      if (type === 'subscription') {
        this.#electronTRPC.sendMessage({
          id: wireId,
          method: 'subscription.stop',
        });
      } else if (abort) {
        this.#electronTRPC.sendMessage({
          id: wireId,
          method: 'request.abort',
        });
      }

      if (!abort) {
        pending.callbacks.complete();
      }
    };
  }
}

export function ipcLink<TRouter extends AnyRouter>(opts?: {
  transformer?: unknown;
}): TRPCLink<TRouter> {
  const transformer = resolveTransformer(opts?.transformer);

  return () => {
    const client = new IPCClient();

    return ({ op }) => {
      return observable((observer) => {
        const signal = op.signal;
        if (signal?.aborted) {
          observer.error(TRPCClientError.from(getAbortError(signal)));
          return;
        }

        const serializedInput =
          transformer && op.input !== undefined ? transformer.input.serialize(op.input) : op.input;

        const requestOperation: Omit<Operation, 'signal'> = {
          id: op.id,
          type: op.type,
          path: op.path,
          input: serializedInput,
          context: {},
        };

        let abortHandler: (() => void) | undefined;

        const detachAbort = () => {
          if (signal && abortHandler) {
            signal.removeEventListener('abort', abortHandler);
            abortHandler = undefined;
          }
        };

        const unsubscribe = client.request(requestOperation, {
          complete() {
            detachAbort();
            observer.complete();
          },
          next(response) {
            let transformed: ReturnType<typeof transformResult<TRouter, unknown>>;
            try {
              transformed = transformResult(response, transformer);
            } catch (cause) {
              detachAbort();
              observer.error(TRPCClientError.from(cause as Error));
              return;
            }

            if (!transformed.ok) {
              detachAbort();
              observer.error(TRPCClientError.from(transformed.error));
              return;
            }

            observer.next({ result: transformed.result });

            if (op.type !== 'subscription') {
              detachAbort();
              observer.complete();
            }
          },
        });

        if (signal) {
          abortHandler = () => {
            detachAbort();
            unsubscribe(true);
            observer.error(TRPCClientError.from(getAbortError(signal)));
          };
          signal.addEventListener('abort', abortHandler, { once: true });
        }

        return () => {
          detachAbort();
          unsubscribe();
        };
      });
    };
  };
}
