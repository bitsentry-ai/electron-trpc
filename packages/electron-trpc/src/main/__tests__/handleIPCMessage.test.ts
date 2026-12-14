import { describe, expect, MockedFunction, test, vi } from 'vitest';
import { z } from 'zod';
import * as trpc from '@trpc/server';
import { observable } from '@trpc/server/observable';
import { EventEmitter } from 'events';
import { handleIPCMessage } from '../handleIPCMessage';
import { IpcMainEvent } from 'electron';

interface MockEvent {
  reply: MockedFunction<IpcMainEvent['reply']>;
  sender: {
    isDestroyed: () => boolean;
    on: (event: string, cb: () => void) => void;
  };
}
const makeEvent = (event: MockEvent) => event as unknown as IpcMainEvent & Pick<MockEvent, 'reply'>;

const ee = new EventEmitter();

const t = trpc.initTRPC.create();
const testRouter = t.router({
  testQuery: t.procedure
    .input(
      z.object({
        id: z.string(),
      })
    )
    .query(({ input }) => {
      return { id: input.id, isTest: true };
    }),
  testSubscription: t.procedure.subscription(() => {
    return observable((emit) => {
      function testResponse() {
        emit.next('test response');
      }

      ee.on('test', testResponse);
      return () => ee.off('test', testResponse);
    });
  }),
});

describe('api', () => {
  test('handles queries', async () => {
    const event = makeEvent({
      reply: vi.fn(),
      sender: {
        isDestroyed: () => false,
        on: () => {},
      },
    });

    await handleIPCMessage({
      createContext: async () => ({}),
      event,
      internalId: '1-1:1',
      message: {
        method: 'request',
        operation: {
          context: {},
          id: 1,
          input: { id: 'test-id' },
          path: 'testQuery',
          type: 'query',
        },
      },
      router: testRouter,
      subscriptions: new Map(),
    });

    expect(event.reply).toHaveBeenCalledOnce();
    expect(event.reply.mock.lastCall![1]).toMatchObject({
      id: 1,
      result: {
        data: {
          id: 'test-id',
          isTest: true,
        },
      },
    });
  });

  test('does not respond if sender is gone', async () => {
    const event = makeEvent({
      reply: vi.fn(),
      sender: {
        isDestroyed: () => true,
        on: () => {},
      },
    });

    await handleIPCMessage({
      createContext: async () => ({}),
      event,
      internalId: '1-1:1',
      message: {
        method: 'request',
        operation: {
          context: {},
          id: 1,
          input: { id: 'test-id' },
          path: 'testQuery',
          type: 'query',
        },
      },
      router: testRouter,
      subscriptions: new Map(),
    });

    expect(event.reply).not.toHaveBeenCalled();
  });

  test('handles subscriptions', async () => {
    const event = makeEvent({
      reply: vi.fn(),
      sender: {
        isDestroyed: () => false,
        on: () => {},
      },
    });

    await handleIPCMessage({
      createContext: async () => ({}),
      message: {
        method: 'request',
        operation: {
          context: {},
          id: 1,
          input: undefined,
          path: 'testSubscription',
          type: 'subscription',
        },
      },
      internalId: '1-1:1',
      subscriptions: new Map(),
      router: testRouter,
      event,
    });

    expect(event.reply).not.toHaveBeenCalled();

    ee.emit('test');

    expect(event.reply).toHaveBeenCalledOnce();
    expect(event.reply.mock.lastCall![1]).toMatchObject({
      id: 1,
      result: {
        data: 'test response',
      },
    });
  });

  test('subscription responds using custom serializer', async () => {
    const event = makeEvent({
      reply: vi.fn(),
      sender: {
        isDestroyed: () => false,
        on: () => {},
      },
    });

    const t = trpc.initTRPC.create({
      transformer: {
        deserialize: (input: unknown) => {
          const serialized = (input as string).replace(/^serialized:/, '');
          return JSON.parse(serialized);
        },
        serialize: (input) => {
          return `serialized:${JSON.stringify(input)}`;
        },
      },
    });

    const testRouter = t.router({
      testSubscription: t.procedure.subscription(() => {
        return observable((emit) => {
          function testResponse() {
            emit.next('test response');
          }

          ee.on('test', testResponse);
          return () => ee.off('test', testResponse);
        });
      }),
    });

    await handleIPCMessage({
      createContext: async () => ({}),
      message: {
        method: 'request',
        operation: {
          context: {},
          id: 1,
          input: undefined,
          path: 'testSubscription',
          type: 'subscription',
        },
      },
      internalId: '1-1:1',
      subscriptions: new Map(),
      router: testRouter,
      event,
    });

    expect(event.reply).not.toHaveBeenCalled();

    ee.emit('test');

    expect(event.reply).toHaveBeenCalledOnce();
    expect(event.reply.mock.lastCall![1]).toMatchObject({
      id: 1,
      result: {
        type: 'data',
        data: 'serialized:"test response"',
      },
    });
  });

  test.each([0, false, '', null])('preserves falsy input %s', async (falsyInput) => {
    const event = makeEvent({
      reply: vi.fn(),
      sender: {
        isDestroyed: () => false,
        on: () => {},
      },
    });

    const router = t.router({
      echo: t.procedure.input((value) => value).query(({ input }) => input),
    });

    await handleIPCMessage({
      event,
      internalId: '1-1:1',
      message: {
        method: 'request',
        operation: {
          context: {},
          id: 1,
          input: falsyInput,
          path: 'echo',
          type: 'query',
        },
      },
      router,
      subscriptions: new Map(),
    });

    expect(event.reply).toHaveBeenCalledOnce();
    expect(event.reply.mock.lastCall![1]).toEqual({
      id: 1,
      result: {
        type: 'data',
        data: falsyInput,
      },
    });
  });

  test('catches createContext errors and responds with TRPC error', async () => {
    const event = makeEvent({
      reply: vi.fn(),
      sender: {
        isDestroyed: () => false,
        on: () => {},
      },
    });

    await expect(
      handleIPCMessage({
        createContext: async () => {
          throw new trpc.TRPCError({ code: 'UNAUTHORIZED', message: 'denied' });
        },
        event,
        internalId: '1-1:1',
        message: {
          method: 'request',
          operation: {
            context: {},
            id: 7,
            input: { id: 'test-id' },
            path: 'testQuery',
            type: 'query',
          },
        },
        router: testRouter,
        subscriptions: new Map(),
      })
    ).resolves.toBeUndefined();

    expect(event.reply).toHaveBeenCalledOnce();
    expect(event.reply.mock.lastCall![1]).toMatchObject({
      id: 7,
      error: {
        message: 'denied',
        data: {
          code: 'UNAUTHORIZED',
        },
      },
    });
  });

  test('removes subscription from map on server completion and synchronous completion', async () => {
    const event = makeEvent({
      reply: vi.fn(),
      sender: {
        isDestroyed: () => false,
        on: () => {},
      },
    });

    const syncCompleteRouter = t.router({
      doneNow: t.procedure.subscription(() =>
        observable<string>((emit) => {
          emit.next('one');
          emit.complete();
        })
      ),
    });

    const subscriptions = new Map();
    await handleIPCMessage({
      event,
      internalId: '1-1:10',
      message: {
        method: 'request',
        operation: {
          context: {},
          id: 10,
          input: undefined,
          path: 'doneNow',
          type: 'subscription',
        },
      },
      router: syncCompleteRouter,
      subscriptions,
    });

    expect(subscriptions.size).toBe(0);
    expect(event.reply).toHaveBeenCalledTimes(2);
    expect(event.reply.mock.calls[0][1]).toMatchObject({
      id: 10,
      result: { type: 'data', data: 'one' },
    });
    expect(event.reply.mock.calls[1][1]).toMatchObject({
      id: 10,
      result: { type: 'stopped' },
    });
  });

  test('removes subscription from map on server error', async () => {
    const event = makeEvent({
      reply: vi.fn(),
      sender: {
        isDestroyed: () => false,
        on: () => {},
      },
    });

    const errRouter = t.router({
      failNow: t.procedure.subscription(() =>
        observable<string>((emit) => {
          emit.error(new trpc.TRPCError({ code: 'BAD_REQUEST', message: 'boom' }));
        })
      ),
    });

    const subscriptions = new Map();
    await handleIPCMessage({
      event,
      internalId: '1-1:11',
      message: {
        method: 'request',
        operation: {
          context: {},
          id: 11,
          input: undefined,
          path: 'failNow',
          type: 'subscription',
        },
      },
      router: errRouter,
      subscriptions,
    });

    expect(subscriptions.size).toBe(0);
    expect(event.reply).toHaveBeenCalledOnce();
    expect(event.reply.mock.lastCall![1]).toMatchObject({
      id: 11,
      error: {
        message: 'boom',
        data: { code: 'BAD_REQUEST' },
      },
    });
  });

  test('prevents leaked subscription when subscription.stop arrives while context is pending', async () => {
    let resolveContext!: () => void;
    const contextPromise = new Promise<Record<string, never>>((resolve) => {
      resolveContext = () => resolve({});
    });
    const subscribed = vi.fn();
    const unsubscribed = vi.fn();

    const router = t.router({
      sub: t.procedure.subscription(() =>
        observable<string>(() => {
          subscribed();
          return unsubscribed;
        })
      ),
    });

    const event = makeEvent({
      reply: vi.fn(),
      sender: {
        isDestroyed: () => false,
        on: () => {},
      },
    });

    const subscriptions = new Map();
    const startPromise = handleIPCMessage({
      createContext: () => contextPromise,
      event,
      internalId: '1-1:20',
      message: {
        method: 'request',
        operation: {
          context: {},
          id: 20,
          input: undefined,
          path: 'sub',
          type: 'subscription',
        },
      },
      router,
      subscriptions,
    });

    await handleIPCMessage({
      event,
      internalId: '1-1:20',
      message: {
        method: 'subscription.stop',
        id: 20,
      },
      router,
      subscriptions,
    });

    resolveContext();
    await startPromise;

    expect(subscribed).not.toHaveBeenCalled();
    expect(subscriptions.size).toBe(0);
  });

  test('supports async generator subscriptions with stop cleanup', async () => {
    const cleaned = vi.fn();
    let emitNext!: (value: string) => void;

    const router = t.router({
      gen: t.procedure.subscription(async function* (opts) {
        try {
          yield 'first';
          const second = await new Promise<string>((resolve) => {
            emitNext = resolve;
            opts.signal?.addEventListener('abort', () => resolve('aborted'), { once: true });
          });
          if (!opts.signal?.aborted) {
            yield second;
          }
        } finally {
          cleaned();
        }
      }),
    });

    const event = makeEvent({
      reply: vi.fn(),
      sender: {
        isDestroyed: () => false,
        on: () => {},
      },
    });

    const subscriptions = new Map();
    await handleIPCMessage({
      event,
      internalId: '1-1:30',
      message: {
        method: 'request',
        operation: {
          context: {},
          id: 30,
          input: undefined,
          path: 'gen',
          type: 'subscription',
        },
      },
      router,
      subscriptions,
    });

    await vi.waitFor(() => {
      expect(event.reply).toHaveBeenCalledWith('electron-trpc', {
        id: 30,
        result: { type: 'data', data: 'first' },
      });
    });

    expect(subscriptions.size).toBe(1);

    await handleIPCMessage({
      event,
      internalId: '1-1:30',
      message: {
        method: 'subscription.stop',
        id: 30,
      },
      router,
      subscriptions,
    });

    await vi.waitFor(() => {
      expect(cleaned).toHaveBeenCalledOnce();
    });
    expect(subscriptions.size).toBe(0);
    expect(typeof emitNext).toBe('function');
  });

  test('propagates request.abort to procedure signal and suppresses late reply', async () => {
    let observedSignal: AbortSignal | undefined;
    let finishProcedure!: () => void;

    const router = t.router({
      slow: t.procedure.query(async ({ signal }) => {
        observedSignal = signal;
        await new Promise<void>((resolve) => {
          finishProcedure = resolve;
        });
        return 'late-result';
      }),
    });

    const event = makeEvent({
      reply: vi.fn(),
      sender: {
        isDestroyed: () => false,
        on: () => {},
      },
    });

    const inFlight = new Map<string, AbortController>();
    const pending = handleIPCMessage({
      event,
      internalId: '1-1:40',
      message: {
        method: 'request',
        operation: {
          context: {},
          id: 40,
          input: undefined,
          path: 'slow',
          type: 'query',
        },
      },
      router,
      subscriptions: new Map(),
      inFlight,
    });

    await vi.waitFor(() => {
      expect(observedSignal).toBeDefined();
    });
    expect(observedSignal!.aborted).toBe(false);

    await handleIPCMessage({
      event,
      internalId: '1-1:40',
      message: {
        method: 'request.abort',
        id: 40,
      },
      router,
      subscriptions: new Map(),
      inFlight,
    });

    expect(observedSignal!.aborted).toBe(true);
    finishProcedure();
    await pending;

    expect(event.reply).not.toHaveBeenCalled();
    expect(inFlight.size).toBe(0);
  });

  test('unwraps tRPC v11 tracked() envelopes in async generator subscriptions', async () => {
    const router = t.router({
      trackedGen: t.procedure.subscription(async function* () {
        yield trpc.tracked('evt-1', { text: 'hello' });
      }),
    });

    const event = makeEvent({
      reply: vi.fn(),
      sender: {
        isDestroyed: () => false,
        on: () => {},
      },
    });

    const subscriptions = new Map();
    await handleIPCMessage({
      event,
      internalId: '1-1:50',
      message: {
        method: 'request',
        operation: {
          context: {},
          id: 50,
          input: undefined,
          path: 'trackedGen',
          type: 'subscription',
        },
      },
      router,
      subscriptions,
    });

    await vi.waitFor(() => {
      expect(event.reply).toHaveBeenCalledTimes(2);
    });
    expect(event.reply.mock.calls[0][1]).toEqual({
      id: 50,
      result: {
        type: 'data',
        id: 'evt-1',
        data: { id: 'evt-1', data: { text: 'hello' } },
      },
    });
    expect(event.reply.mock.calls[1][1]).toEqual({
      id: 50,
      result: { type: 'stopped' },
    });
    expect(subscriptions.size).toBe(0);
  });

  test('cleans up async generator when event.reply throws on yielded value', async () => {
    const cleaned = vi.fn();
    let aborted = false;

    const router = t.router({
      gen: t.procedure.subscription(async function* (opts) {
        opts.signal?.addEventListener('abort', () => {
          aborted = true;
        });
        try {
          yield 'bad-payload';
          yield 'unreachable';
        } finally {
          cleaned();
        }
      }),
    });

    const reply = vi
      .fn<IpcMainEvent['reply']>()
      .mockImplementationOnce(() => {
        throw new Error('DataCloneError');
      })
      .mockImplementation(() => {});

    const event = makeEvent({
      reply,
      sender: {
        isDestroyed: () => false,
        on: () => {},
      },
    });

    const subscriptions = new Map();
    await handleIPCMessage({
      event,
      internalId: '1-1:51',
      message: {
        method: 'request',
        operation: {
          context: {},
          id: 51,
          input: undefined,
          path: 'gen',
          type: 'subscription',
        },
      },
      router,
      subscriptions,
    });

    await vi.waitFor(() => {
      expect(cleaned).toHaveBeenCalledOnce();
    });
    expect(aborted).toBe(true);
    expect(subscriptions.size).toBe(0);
    expect(reply).toHaveBeenCalledTimes(2);
    expect(reply.mock.calls[1][1]).toMatchObject({
      id: 51,
      error: { message: 'DataCloneError' },
    });
  });

  test('cleans up subscription entry if result.subscribe throws synchronously', async () => {
    const router = t.router({
      badSub: t.procedure.subscription(() =>
        observable<string>(() => {
          throw new Error('subscribe boom');
        })
      ),
    });

    const event = makeEvent({
      reply: vi.fn(),
      sender: {
        isDestroyed: () => false,
        on: () => {},
      },
    });

    const subscriptions = new Map();
    await handleIPCMessage({
      event,
      internalId: '1-1:52',
      message: {
        method: 'request',
        operation: {
          context: {},
          id: 52,
          input: undefined,
          path: 'badSub',
          type: 'subscription',
        },
      },
      router,
      subscriptions,
    });

    expect(subscriptions.size).toBe(0);
    expect(event.reply).toHaveBeenCalledOnce();
    expect(event.reply.mock.lastCall![1]).toMatchObject({
      id: 52,
      error: { message: 'subscribe boom' },
    });
  });

  test('treats senderFrame === null as gone and isolates throwing unsubscribe on stop', async () => {
    const nullFrameEvent = {
      reply: vi.fn(),
      sender: {
        isDestroyed: () => false,
        on: () => {},
      },
      senderFrame: null,
    } as unknown as IpcMainEvent & Pick<MockEvent, 'reply'>;

    await handleIPCMessage({
      event: nullFrameEvent,
      internalId: '1-1:53',
      message: {
        method: 'request',
        operation: {
          context: {},
          id: 53,
          input: { id: 'test-id' },
          path: 'testQuery',
          type: 'query',
        },
      },
      router: testRouter,
      subscriptions: new Map(),
    });
    expect(nullFrameEvent.reply).not.toHaveBeenCalled();

    const subscriptions = new Map([
      [
        '1-1:54',
        {
          unsubscribe() {
            throw new Error('unsubscribe failed');
          },
        },
      ],
    ]);

    await expect(
      handleIPCMessage({
        event: makeEvent({
          reply: vi.fn(),
          sender: { isDestroyed: () => false, on: () => {} },
        }),
        internalId: '1-1:54',
        message: { method: 'subscription.stop', id: 54 },
        router: testRouter,
        subscriptions,
      })
    ).resolves.toBeUndefined();
    expect(subscriptions.size).toBe(0);
  });
});
