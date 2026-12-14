import type { AnyRouter, CombinedDataTransformer, inferRouterError } from '@trpc/server';
import type { TRPCResponse, TRPCResponseMessage, TRPCResultMessage } from '@trpc/server/rpc';

interface SingleDataTransformer {
  serialize: (object: unknown) => unknown;
  deserialize: (object: unknown) => unknown;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}

function isDataResult(
  result: Record<string, unknown>
): result is Record<string, unknown> & { data?: unknown } {
  return !result['type'] || result['type'] === 'data';
}

export function resolveTransformer(transformer?: unknown): CombinedDataTransformer | null {
  if (!transformer || (typeof transformer !== 'object' && typeof transformer !== 'function')) {
    return null;
  }

  if ('input' in transformer && 'output' in transformer) {
    return transformer as CombinedDataTransformer;
  }

  const single = transformer as SingleDataTransformer;
  return {
    input: single,
    output: single,
  };
}

class TransformResultError extends Error {
  constructor() {
    super('Unable to transform response from server');
  }
}

/** @internal */
export function transformResult<TRouter extends AnyRouter, TOutput>(
  response:
    | TRPCResponseMessage<TOutput, inferRouterError<TRouter>>
    | TRPCResponse<TOutput, inferRouterError<TRouter>>,
  transformer: CombinedDataTransformer | null
):
  | {
      ok: true;
      result: TRPCResultMessage<TOutput>['result'];
    }
  | {
      ok: false;
      error: {
        error: inferRouterError<TRouter>;
      };
    } {
  if ('error' in response) {
    let error: unknown;
    try {
      error = transformer ? transformer.output.deserialize(response.error) : response.error;
    } catch {
      throw new TransformResultError();
    }

    if (!isRecord(error) || typeof error['code'] !== 'number') {
      throw new TransformResultError();
    }

    return {
      ok: false,
      error: (transformer ? { ...response, error } : response) as {
        error: inferRouterError<TRouter>;
      },
    };
  }

  const rawResult = response.result;
  if (!isRecord(rawResult)) {
    throw new TransformResultError();
  }

  if (!transformer) {
    return {
      ok: true,
      result: rawResult as TRPCResultMessage<TOutput>['result'],
    };
  }

  if (isDataResult(rawResult)) {
    let data: unknown;
    try {
      data = transformer.output.deserialize(rawResult.data);
    } catch {
      throw new TransformResultError();
    }

    return {
      ok: true,
      result: {
        ...rawResult,
        type: 'data',
        data: data as TOutput,
      } as TRPCResultMessage<TOutput>['result'],
    };
  }

  return {
    ok: true,
    result: rawResult as TRPCResultMessage<TOutput>['result'],
  };
}
