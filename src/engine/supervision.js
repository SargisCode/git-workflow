import { constants as osConstants } from 'node:os';
import { OperationCancelledError, OperationTimeoutError } from '../utils/errors.js';
import { currentOperation } from './context.js';
import { terminateTree } from './process.js';

export const exitCodeFromSignal = (signal) => {
  const number = signal ? osConstants.signals[signal] : undefined;
  return number ? 128 + number : 1;
};

export function stopReason(signal) {
  const reason = signal?.reason;
  if (reason instanceof OperationCancelledError || reason instanceof OperationTimeoutError) return reason;
  return new OperationCancelledError();
}

export function supervise({ signal, timeout }) {
  const operation = currentOperation();
  const signals = [signal, operation?.signal].filter(Boolean);
  if (Number.isFinite(timeout) && timeout > 0) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(new OperationTimeoutError(Math.round(timeout / 1000))), timeout);
    timer.unref?.();
    signals.push(controller.signal);
    return { operation, signal: AbortSignal.any(signals), release: () => clearTimeout(timer) };
  }
  return { operation, signal: signals.length > 1 ? AbortSignal.any(signals) : signals[0] ?? null, release: () => {} };
}

export function watch(child, signal, onStop) {
  if (!signal) return () => {};
  const stop = () => {
    onStop(stopReason(signal));
    terminateTree(child);
  };
  if (signal.aborted) {
    stop();
    return () => {};
  }
  signal.addEventListener('abort', stop, { once: true });
  return () => signal.removeEventListener('abort', stop);
}
