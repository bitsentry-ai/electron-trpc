import { beforeEach, describe, expect, test, vi } from 'vitest';
import { createTRPCProxyClient } from '@trpc/client';
import { initTRPC } from '@trpc/server';
import { observable } from '@trpc/server/observable';
import type { TRPCResponseMessage } from '@trpc/server/rpc';
import z from 'zod';
import type { RendererGlobalElectronTRPC } from '../../types';
import { ipcLink } from '../ipcLink';
import superjson from 'superjson';

const t = initTRPC.create();
const _router = t.router({
  testQuery: t.procedure.query(() => 'query success'),
  testMutation: t.procedure.input(z.string()).mutation(() => 'mutation success'),
  testSubscription: t.procedure.subscription(() => observable<string>(() => {})),
  testInputs: t.procedure
    .input(z.object({ str: z.string(), date: z.date(), bigint: z.bigint().optional() }))
    .query((input) => {
      return input;
    }),
});

type Router = typeof _router;

const electronTRPC = {} as RendererGlobalElectronTRPC;
let handlers: ((message: TRPCResponseMessage) => void)[] = [];
beforeEach(() => {
  handlers = [];
  electronTRPC.sendMessage = vi.fn();
  electronTRPC.onMessage = vi.fn().mockImplementation((handler) => {
    handlers.push(handler);
  });
});

vi.stubGlobal('electronTRPC', electronTRPC);

describe('ipcLink', () => {
  test('can create ipcLink', () => {
    expect(() => createTRPCProxyClient({ links: [ipcLink()] })).not.toThrow();
  });

  describe('operations', () => {
    let client: ReturnType<typeof createTRPCProxyClient<Router>>;
    const mock = vi.mocked(electronTRPC);

    beforeEach(() => {
      client = createTRPCProxyClient({ links: [ipcLink()] });
    });

    test('routes query to/from', async () => {
      const queryResponse = vi.fn();

      const query = client.testQuery.query().then(queryResponse);

      expect(mock.sendMessage).toHaveBeenCalledTimes(1);
      expect(mock.sendMessage).toHaveBeenCalledWith({
        method: 'request',
        operation: {
          context: {},
          id: 1,
          input: undefined,
          path: 'testQuery',
          type: 'query',
        },
      });

      expect(queryResponse).not.toHaveBeenCalled();

      handlers[0]({
        id: 1,
        result: {
          type: 'data',
          data: 'query success',
        },
      });

      await query;

      expect(queryResponse).toHaveBeenCalledTimes(1);
      expect(queryResponse).toHaveBeenCalledWith('query success');
    });

    test('routes mutation to/from', async () => {
      const mutationResponse = vi.fn();

      const mutation = client.testMutation.mutate('test input').then(mutationResponse);

      expect(mock.sendMessage).toHaveBeenCalledTimes(1);
      expect(mock.sendMessage).toHaveBeenCalledWith({
        method: 'request',
        operation: {
          context: {},
          id: 1,
          input: 'test input',
          path: 'testMutation',
          type: 'mutation',
        },
      });

      mock.sendMessage.mockClear();

      handlers[0]({
        id: 1,
        result: {
          type: 'data',
          data: 'mutation success',
        },
      });

      await mutation;

      expect(mutationResponse).toHaveBeenCalledTimes(1);
      expect(mutationResponse).toHaveBeenCalledWith('mutation success');
    });

    test('routes subscription to/from', async () => {
      /*
       * Subscription is routed to the server
       */
      const subscriptionResponse = vi.fn();
      const subscriptionComplete = vi.fn();

      const subscription = client.testSubscription.subscribe(undefined, {
        onData: subscriptionResponse,
        onComplete: subscriptionComplete,
      });

      expect(mock.sendMessage).toHaveBeenCalledTimes(1);
      expect(mock.sendMessage).toHaveBeenCalledWith({
        method: 'request',
        operation: {
          context: {},
          id: 1,
          input: undefined,
          path: 'testSubscription',
          type: 'subscription',
        },
      });

      /*
       * Multiple responses from the server
       */
      const respond = (str: string) =>
        handlers[0]({
          id: 1,
          result: {
            type: 'data',
            data: str,
          },
        });

      respond('test 1');
      respond('test 2');
      respond('test 3');

      expect(subscriptionResponse).toHaveBeenCalledTimes(3);
      expect(subscriptionComplete).not.toHaveBeenCalled();

      /*
       * Unsubscribe informs the server
       */
      subscription.unsubscribe();

      expect(mock.sendMessage).toHaveBeenCalledTimes(2);
      expect(mock.sendMessage.mock.calls[1]).toEqual([
        {
          id: 1,
          method: 'subscription.stop',
        },
      ]);

      expect(subscriptionComplete).toHaveBeenCalledTimes(1);

      /*
       * Should not receive any more messages after unsubscribing
       */
      respond('test 4');

      expect(subscriptionResponse).toHaveBeenCalledTimes(3);
    });

    test('interlaces responses', async () => {
      const queryResponse1 = vi.fn();
      const queryResponse2 = vi.fn();
      const queryResponse3 = vi.fn();

      const query1 = client.testQuery.query().then(queryResponse1);
      /* const query2 = */ client.testQuery.query().then(queryResponse2);
      const query3 = client.testQuery.query().then(queryResponse3);

      expect(mock.sendMessage).toHaveBeenCalledTimes(3);

      expect(queryResponse1).not.toHaveBeenCalled();
      expect(queryResponse2).not.toHaveBeenCalled();
      expect(queryResponse3).not.toHaveBeenCalled();

      // Respond to queries in a different order
      handlers[0]({
        id: 1,
        result: {
          type: 'data',
          data: 'query success 1',
        },
      });
      handlers[0]({
        id: 3,
        result: {
          type: 'data',
          data: 'query success 3',
        },
      });

      await Promise.all([query1, query3]);

      expect(queryResponse1).toHaveBeenCalledTimes(1);
      expect(queryResponse1).toHaveBeenCalledWith('query success 1');
      expect(queryResponse2).not.toHaveBeenCalled();
      expect(queryResponse3).toHaveBeenCalledTimes(1);
      expect(queryResponse3).toHaveBeenCalledWith('query success 3');
    });
  });

  test('serializes inputs/outputs', async () => {
    const client = createTRPCProxyClient<Router>({
      links: [ipcLink({ transformer: superjson })],
    });

    const mock = vi.mocked(electronTRPC);
    const queryResponse = vi.fn();

    const input = {
      str: 'my string',
      date: new Date('January 1, 2000 01:23:45'),
      bigint: BigInt(12345),
    };

    const query = client.testInputs.query(input).then(queryResponse);

    expect(mock.sendMessage).toHaveBeenCalledTimes(1);
    expect(mock.sendMessage).toHaveBeenCalledWith({
      method: 'request',
      operation: {
        context: {},
        id: 1,
        input: superjson.serialize(input),
        path: 'testInputs',
        type: 'query',
      },
    });

    expect(queryResponse).not.toHaveBeenCalled();

    handlers[0]({
      id: 1,
      result: {
        type: 'data',
        data: superjson.serialize(input),
      },
    });

    await query;

    expect(queryResponse).toHaveBeenCalledTimes(1);
    expect(queryResponse).toHaveBeenCalledWith(input);
  });

  test('serializes inputs with custom transformer', async () => {
    const client = createTRPCProxyClient<Router>({
      links: [
        ipcLink({
          transformer: {
            serialize: (input: unknown) => JSON.stringify(input),
            deserialize: (input: string) => JSON.parse(input),
          },
        }),
      ],
    });

    const mock = vi.mocked(electronTRPC);
    const queryResponse = vi.fn();

    const input = {
      str: 'my string',
      date: new Date('January 1, 2000 01:23:45'),
    };

    const query = client.testInputs.query(input).then(queryResponse);

    expect(mock.sendMessage).toHaveBeenCalledTimes(1);
    expect(mock.sendMessage).toHaveBeenCalledWith({
      method: 'request',
      operation: {
        id: 1,
        context: {},
        input: JSON.stringify(input),
        path: 'testInputs',
        type: 'query',
      },
    });

    expect(queryResponse).not.toHaveBeenCalled();

    handlers[0]({
      id: 1,
      result: {
        type: 'data',
        data: JSON.stringify(input),
      },
    });

    await query;

    expect(queryResponse).toHaveBeenCalledTimes(1);
    expect(queryResponse).toHaveBeenCalledWith({ ...input, date: input.date.toISOString() });
  });

  test('reuses a single onMessage listener across multiple ipcLink clients', () => {
    createTRPCProxyClient<Router>({ links: [ipcLink()] });
    createTRPCProxyClient<Router>({ links: [ipcLink()] });
    createTRPCProxyClient<Router>({ links: [ipcLink()] });

    expect(electronTRPC.onMessage).toHaveBeenCalledTimes(1);
    expect(handlers).toHaveLength(1);
  });

  test('does not send duplicate subscription.stop on repeated unsubscribe or server stopped/error', () => {
    const client = createTRPCProxyClient<Router>({ links: [ipcLink()] });
    const mock = vi.mocked(electronTRPC);
    const onStopped = vi.fn();
    const onComplete = vi.fn();
    const onError = vi.fn();

    const sub1 = client.testSubscription.subscribe(undefined, {
      onStopped,
      onComplete,
    });
    sub1.unsubscribe();
    sub1.unsubscribe();

    expect(mock.sendMessage).toHaveBeenCalledTimes(2);
    expect(mock.sendMessage.mock.calls[1]).toEqual([{ id: 1, method: 'subscription.stop' }]);
    expect(onComplete).toHaveBeenCalledTimes(1);

    mock.sendMessage.mockClear();
    onComplete.mockClear();

    client.testSubscription.subscribe(undefined, {
      onStopped,
      onComplete,
    });

    handlers[0]({
      id: 2,
      result: {
        type: 'stopped',
      },
    });

    expect(onStopped).toHaveBeenCalledTimes(1);
    expect(onComplete).toHaveBeenCalledTimes(1);
    expect(mock.sendMessage).toHaveBeenCalledTimes(1);

    mock.sendMessage.mockClear();

    client.testSubscription.subscribe(undefined, {
      onError,
    });

    handlers[0]({
      id: 3,
      error: {
        code: -32603,
        message: 'sub failed',
        data: { code: 'INTERNAL_SERVER_ERROR', httpStatus: 500 },
      },
    });

    expect(onError).toHaveBeenCalledTimes(1);
    expect(mock.sendMessage).toHaveBeenCalledTimes(1);
  });

  test('rejects query on server error', async () => {
    const client = createTRPCProxyClient<Router>({ links: [ipcLink()] });

    const failed = client.testQuery.query();
    handlers[0]({
      id: 1,
      error: {
        code: -32600,
        message: 'bad request',
        data: { code: 'BAD_REQUEST', httpStatus: 400 },
      },
    });

    await expect(failed).rejects.toThrow('bad request');
  });

  test('handles id 0 responses', () => {
    const link = ipcLink<Router>()({} as never);
    const nextSpy = vi.fn();
    const completeSpy = vi.fn();
    link({
      op: {
        id: 0,
        type: 'query',
        path: 'testQuery',
        input: undefined,
        context: {},
        signal: null,
      },
      next: vi.fn(),
    }).subscribe({
      next: nextSpy,
      complete: completeSpy,
    });

    handlers[0]({
      id: 0,
      result: {
        type: 'data',
        data: 'zero-id-ok',
      },
    });

    expect(nextSpy).toHaveBeenCalledWith({
      result: {
        type: 'data',
        data: 'zero-id-ok',
      },
    });
    expect(completeSpy).toHaveBeenCalledTimes(1);
  });

  test('assigns collision-free wire IDs across concurrent ipcLink clients', async () => {
    const clientA = createTRPCProxyClient<Router>({ links: [ipcLink()] });
    const clientB = createTRPCProxyClient<Router>({ links: [ipcLink()] });
    const mock = vi.mocked(electronTRPC);

    const promiseA = clientA.testQuery.query();
    const promiseB = clientB.testQuery.query();

    expect(mock.sendMessage).toHaveBeenCalledTimes(2);
    const reqA = mock.sendMessage.mock.calls[0][0];
    const reqB = mock.sendMessage.mock.calls[1][0];
    expect(reqA.method).toBe('request');
    expect(reqB.method).toBe('request');
    if (reqA.method !== 'request' || reqB.method !== 'request') {
      throw new Error('Expected request messages');
    }
    expect(reqA.operation.id).not.toBe(reqB.operation.id);

    handlers[0]({
      id: reqB.operation.id,
      result: { type: 'data', data: 'from-B' },
    });
    handlers[0]({
      id: reqA.operation.id,
      result: { type: 'data', data: 'from-A' },
    });

    await expect(promiseA).resolves.toBe('from-A');
    await expect(promiseB).resolves.toBe('from-B');
  });

  test('strips non-cloneable op.context and cleans up pending state if sendMessage throws', async () => {
    const client = createTRPCProxyClient<Router>({ links: [ipcLink()] });
    const mock = vi.mocked(electronTRPC);

    const okQuery = client.testQuery.query(undefined, {
      context: { uncloneable: () => 'fn' },
    });
    expect(mock.sendMessage).toHaveBeenCalledWith({
      method: 'request',
      operation: {
        id: 1,
        type: 'query',
        path: 'testQuery',
        input: undefined,
        context: {},
      },
    });
    handlers[0]({
      id: 1,
      result: { type: 'data', data: 'ok' },
    });
    await expect(okQuery).resolves.toBe('ok');

    mock.sendMessage.mockImplementationOnce(() => {
      throw new Error('DataCloneError');
    });
    await expect(client.testQuery.query()).rejects.toThrow('DataCloneError');

    // Late response for the failed request ID must be ignored without crashing.
    expect(() =>
      handlers[0]({
        id: 2,
        result: { type: 'data', data: 'stale' },
      })
    ).not.toThrow();
  });

  test('supports AbortSignal for pre-aborted and in-flight queries and subscriptions', async () => {
    const client = createTRPCProxyClient<Router>({ links: [ipcLink()] });
    const mock = vi.mocked(electronTRPC);

    const preAborted = new AbortController();
    preAborted.abort(new Error('already cancelled'));
    await expect(client.testQuery.query(undefined, { signal: preAborted.signal })).rejects.toThrow(
      'already cancelled'
    );
    expect(mock.sendMessage).not.toHaveBeenCalled();

    const controller = new AbortController();
    const inFlight = client.testQuery.query(undefined, { signal: controller.signal });
    expect(mock.sendMessage).toHaveBeenCalledTimes(1);

    controller.abort(new Error('cancelled mid-flight'));
    await expect(inFlight).rejects.toThrow('cancelled mid-flight');
    expect(mock.sendMessage).toHaveBeenCalledTimes(2);
    expect(mock.sendMessage.mock.calls[1]).toEqual([{ id: 2, method: 'request.abort' }]);

    const subController = new AbortController();
    const onError = vi.fn();
    client.testSubscription.subscribe(undefined, {
      signal: subController.signal,
      onError,
    });

    subController.abort(new Error('stop sub'));
    expect(mock.sendMessage.mock.lastCall).toEqual([{ id: 3, method: 'subscription.stop' }]);
    expect(onError).toHaveBeenCalledTimes(1);
  });

  test('routes transformer deserialization errors to observer.error instead of throwing uncaught', async () => {
    const client = createTRPCProxyClient<Router>({
      links: [
        ipcLink({
          transformer: {
            serialize: (input: unknown) => input,
            deserialize: () => {
              throw new Error('corrupt payload');
            },
          },
        }),
      ],
    });

    const query = client.testQuery.query();
    expect(() =>
      handlers[0]({
        id: 1,
        result: {
          type: 'data',
          data: 'raw',
        },
      })
    ).not.toThrow();

    await expect(query).rejects.toThrow();
  });
});
