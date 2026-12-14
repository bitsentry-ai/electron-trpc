import { callTRPCProcedure, getTRPCErrorShape, isTrackedEnvelope, TRPCError } from '@trpc/server';
import type { AnyRouter, inferRouterContext, ProcedureType } from '@trpc/server';
import type { TRPCResponseMessage } from '@trpc/server/rpc';
import type { IpcMainEvent } from 'electron';
import { isObservable, type Observable, type Unsubscribable } from '@trpc/server/observable';
import { getTRPCErrorFromUnknown } from './utils';
import type { CreateContextOptions } from './types';
import { ELECTRON_TRPC_CHANNEL } from '../constants';
import type { ETRPCRequest } from '../types';

type Awaitable<T> = T | PromiseLike<T>;

const ABORT_SENTINEL = Symbol('abort');

function isSenderGone(event: IpcMainEvent): boolean {
  return (
    event.sender.isDestroyed() ||
    event.senderFrame === null ||
    event.senderFrame?.isDestroyed?.() === true
  );
}

function isPromiseLike<T>(value: Awaitable<T>): value is PromiseLike<T> {
  return (
    typeof value === 'object' &&
    value !== null &&
    'then' in value &&
    typeof value.then === 'function'
  );
}

function isAsyncIterable(value: unknown): value is AsyncIterable<unknown> {
  return typeof value === 'object' && value !== null && Symbol.asyncIterator in value;
}

function deleteIfSame<K, V>(map: Map<K, V>, key: K, expected: V) {
  if (map.get(key) === expected) {
    map.delete(key);
  }
}

function safeUnsubscribe(sub: Unsubscribable | undefined) {
  if (!sub) {
    return;
  }
  try {
    sub.unsubscribe();
  } catch {
    // Isolate teardown failures so control messages cannot trigger unhandled rejections.
  }
}

function safeIteratorReturn(iterator: AsyncIterator<unknown>) {
  if (!iterator.return) {
    return;
  }
  try {
    void Promise.resolve(iterator.return()).catch(() => {});
  } catch {
    // Ignore synchronous teardown errors from user generators.
  }
}

function stopSubscription(subscriptions: Map<string, Unsubscribable>, internalId: string) {
  const existing = subscriptions.get(internalId);
  if (!existing) {
    return;
  }
  subscriptions.delete(internalId);
  safeUnsubscribe(existing);
}

function abortInFlight(inFlight: Map<string, AbortController> | undefined, internalId: string) {
  const controller = inFlight?.get(internalId);
  if (!controller) {
    return;
  }
  inFlight?.delete(internalId);
  controller.abort();
}

interface SubscriptionResponder {
  respondData: (data: unknown) => void;
  respondError: (cause: unknown) => void;
  respondStopped: () => void;
}

interface SubscriptionAttachContext {
  internalId: string;
  event: IpcMainEvent;
  subscriptions: Map<string, Unsubscribable>;
  abortController: AbortController;
  responder: SubscriptionResponder;
}

function attachObservableSubscription(
  result: Observable<unknown, unknown>,
  { internalId, event, subscriptions, abortController, responder }: SubscriptionAttachContext
) {
  let settled = false;
  let unsubscribed = false;
  const subRef: { current?: Unsubscribable } = {};

  const entry: Unsubscribable = {
    unsubscribe() {
      if (unsubscribed) {
        return;
      }
      unsubscribed = true;
      deleteIfSame(subscriptions, internalId, entry);
      abortController.abort();
      safeUnsubscribe(subRef.current);
    },
  };

  subscriptions.set(internalId, entry);

  try {
    subRef.current = result.subscribe({
      next(data) {
        if (unsubscribed || isSenderGone(event)) {
          entry.unsubscribe();
          return;
        }
        try {
          responder.respondData(data);
        } catch (cause) {
          settled = true;
          entry.unsubscribe();
          responder.respondError(cause);
        }
      },
      error(err) {
        if (unsubscribed) {
          return;
        }
        settled = true;
        deleteIfSame(subscriptions, internalId, entry);
        responder.respondError(err);
      },
      complete() {
        if (unsubscribed) {
          return;
        }
        settled = true;
        deleteIfSame(subscriptions, internalId, entry);
        responder.respondStopped();
      },
    });
  } catch (cause) {
    const wasUnsubscribed = unsubscribed;
    entry.unsubscribe();
    if (!wasUnsubscribed) {
      responder.respondError(cause);
    }
    return;
  }

  if (settled || unsubscribed) {
    deleteIfSame(subscriptions, internalId, entry);
    if (unsubscribed && !settled) {
      safeUnsubscribe(subRef.current);
    }
  }
}

function nextWithAbort(
  iterator: AsyncIterator<unknown>,
  signal: AbortSignal
): Promise<IteratorResult<unknown> | typeof ABORT_SENTINEL> {
  if (signal.aborted) {
    return Promise.resolve(ABORT_SENTINEL);
  }

  let onAbort: (() => void) | undefined;
  const abortRace = new Promise<typeof ABORT_SENTINEL>((resolve) => {
    onAbort = () => resolve(ABORT_SENTINEL);
    signal.addEventListener('abort', onAbort, { once: true });
  });

  return Promise.race([iterator.next(), abortRace]).finally(() => {
    if (onAbort) {
      signal.removeEventListener('abort', onAbort);
    }
  });
}

async function pumpAsyncIterator({
  iterator,
  signal,
  isStopped,
  entry,
  internalId,
  event,
  subscriptions,
  responder,
}: {
  iterator: AsyncIterator<unknown>;
  signal: AbortSignal;
  isStopped: () => boolean;
  entry: Unsubscribable;
  internalId: string;
  event: IpcMainEvent;
  subscriptions: Map<string, Unsubscribable>;
  responder: SubscriptionResponder;
}) {
  try {
    for (;;) {
      if (isStopped()) {
        return;
      }
      const next = await nextWithAbort(iterator, signal);
      if (next === ABORT_SENTINEL || isStopped()) {
        return;
      }
      if (next.done) {
        deleteIfSame(subscriptions, internalId, entry);
        responder.respondStopped();
        return;
      }
      if (isSenderGone(event)) {
        entry.unsubscribe();
        return;
      }
      responder.respondData(next.value);
    }
  } catch (cause) {
    if (!isStopped()) {
      entry.unsubscribe();
      responder.respondError(cause);
    }
  } finally {
    deleteIfSame(subscriptions, internalId, entry);
  }
}

function attachAsyncIterableSubscription(
  iterable: AsyncIterable<unknown>,
  { internalId, event, subscriptions, abortController, responder }: SubscriptionAttachContext
) {
  const iterator = iterable[Symbol.asyncIterator]();
  let stopped = false;

  const entry: Unsubscribable = {
    unsubscribe() {
      if (stopped) {
        return;
      }
      stopped = true;
      deleteIfSame(subscriptions, internalId, entry);
      abortController.abort();
      safeIteratorReturn(iterator);
    },
  };

  subscriptions.set(internalId, entry);

  void pumpAsyncIterator({
    iterator,
    signal: abortController.signal,
    isStopped: () => stopped,
    entry,
    internalId,
    event,
    subscriptions,
    responder,
  });
}

function attachSubscriptionResult(
  result: unknown,
  path: string,
  context: SubscriptionAttachContext
) {
  if (isObservable(result)) {
    attachObservableSubscription(result, context);
    return;
  }

  if (isAsyncIterable(result)) {
    attachAsyncIterableSubscription(result, context);
    return;
  }

  throw new TRPCError({
    message: `Subscription ${path} did not return an observable or async iterable`,
    code: 'INTERNAL_SERVER_ERROR',
  });
}

function createResponder<TRouter extends AnyRouter>({
  event,
  router,
  id,
  type,
  path,
  getInput,
  getCtx,
}: {
  event: IpcMainEvent;
  router: TRouter;
  id: number | string | null;
  type: ProcedureType;
  path: string;
  getInput: () => unknown;
  getCtx: () => unknown;
}): SubscriptionResponder {
  const config = router._def._config;
  const outputSerialize = config.transformer.output.serialize;

  const send = (response: TRPCResponseMessage) => {
    if (isSenderGone(event)) {
      return;
    }
    event.reply(ELECTRON_TRPC_CHANNEL, response);
  };

  return {
    respondData(data) {
      if (isTrackedEnvelope(data)) {
        const [eventId, payload] = data;
        send({
          id,
          result: {
            type: 'data',
            id: eventId,
            data: outputSerialize({ id: eventId, data: payload }),
          },
        });
        return;
      }

      send({
        id,
        result: {
          type: 'data',
          data: outputSerialize(data),
        },
      });
    },
    respondStopped() {
      try {
        send({
          id,
          result: {
            type: 'stopped',
          },
        });
      } catch {
        // Ignore teardown send errors when the renderer frame has gone away.
      }
    },
    respondError(cause) {
      try {
        const error = getTRPCErrorFromUnknown(cause);
        const shape = getTRPCErrorShape({
          config,
          error,
          type,
          path,
          input: getInput(),
          ctx: getCtx(),
        });
        send({
          id,
          error: outputSerialize(shape),
        });
      } catch {
        // Guard against serialization or reply failures causing unhandled rejections.
      }
    },
  };
}

function registerPendingOperation({
  type,
  internalId,
  subscriptions,
  inFlight,
  abortController,
  onCancel,
}: {
  type: ProcedureType;
  internalId: string;
  subscriptions: Map<string, Unsubscribable>;
  inFlight?: Map<string, AbortController>;
  abortController: AbortController;
  onCancel: () => void;
}): Unsubscribable | undefined {
  if (type === 'subscription') {
    const placeholder: Unsubscribable = {
      unsubscribe() {
        onCancel();
        abortController.abort();
      },
    };
    stopSubscription(subscriptions, internalId);
    subscriptions.set(internalId, placeholder);
    return placeholder;
  }

  inFlight?.set(internalId, abortController);
  return undefined;
}

function cleanupCancelledResult(result: unknown) {
  if (isAsyncIterable(result)) {
    safeIteratorReturn(result[Symbol.asyncIterator]());
  }
}

interface HandleRequestParams<TRouter extends AnyRouter> {
  router: TRouter;
  createContext?: (opts: CreateContextOptions) => Awaitable<inferRouterContext<TRouter>>;
  internalId: string;
  operation: Extract<ETRPCRequest, { method: 'request' }>['operation'];
  event: IpcMainEvent;
  subscriptions: Map<string, Unsubscribable>;
  inFlight?: Map<string, AbortController>;
}

async function handleRequestOperation<TRouter extends AnyRouter>({
  router,
  createContext,
  internalId,
  operation,
  event,
  subscriptions,
  inFlight,
}: HandleRequestParams<TRouter>) {
  const { type, input: serializedInput, path, id } = operation;
  const abortController = new AbortController();
  let input: unknown;
  let ctx: unknown = {};
  let pendingCancelled = false;

  const isAborted = () => pendingCancelled || abortController.signal.aborted;
  const pendingSubPlaceholder = registerPendingOperation({
    type,
    internalId,
    subscriptions,
    inFlight,
    abortController,
    onCancel: () => {
      pendingCancelled = true;
    },
  });

  const responder = createResponder({
    event,
    router,
    id,
    type,
    path,
    getInput: () => input,
    getCtx: () => ctx,
  });

  try {
    input =
      serializedInput !== undefined
        ? router._def._config.transformer.input.deserialize(serializedInput)
        : undefined;

    if (createContext) {
      const maybeCtx = createContext({ event });
      ctx = (isPromiseLike(maybeCtx) ? await maybeCtx : maybeCtx) ?? {};
    }

    if (isAborted() || isSenderGone(event)) {
      return;
    }

    const result = await callTRPCProcedure({
      router,
      ctx,
      path,
      getRawInput: () => Promise.resolve(input),
      type,
      signal: abortController.signal,
      batchIndex: 0,
    });

    if (type !== 'subscription') {
      if (!abortController.signal.aborted) {
        responder.respondData(result);
      }
      return;
    }

    if (isAborted() || isSenderGone(event)) {
      cleanupCancelledResult(result);
      return;
    }

    attachSubscriptionResult(result, path, {
      internalId,
      event,
      subscriptions,
      abortController,
      responder,
    });
  } catch (cause) {
    if (!isAborted()) {
      responder.respondError(cause);
    }
  } finally {
    if (inFlight) {
      deleteIfSame(inFlight, internalId, abortController);
    }
    if (pendingSubPlaceholder) {
      deleteIfSame(subscriptions, internalId, pendingSubPlaceholder);
    }
  }
}

export async function handleIPCMessage<TRouter extends AnyRouter>({
  router,
  createContext,
  internalId,
  message,
  event,
  subscriptions,
  inFlight,
}: {
  router: TRouter;
  createContext?: (opts: CreateContextOptions) => Awaitable<inferRouterContext<TRouter>>;
  internalId: string;
  message: ETRPCRequest;
  event: IpcMainEvent;
  subscriptions: Map<string, Unsubscribable>;
  inFlight?: Map<string, AbortController>;
}) {
  if (message.method === 'subscription.stop') {
    abortInFlight(inFlight, internalId);
    stopSubscription(subscriptions, internalId);
    return;
  }

  if (message.method === 'request.abort') {
    abortInFlight(inFlight, internalId);
    return;
  }

  if (isSenderGone(event)) {
    return;
  }

  await handleRequestOperation({
    router,
    createContext,
    internalId,
    operation: message.operation,
    event,
    subscriptions,
    inFlight,
  });
}
