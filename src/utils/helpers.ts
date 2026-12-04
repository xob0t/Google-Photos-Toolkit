export function dateToHHMMSS(date: Date): string {
  const options: Intl.DateTimeFormatOptions = { hour: '2-digit', minute: '2-digit', second: '2-digit' };
  return date.toLocaleTimeString('en-GB', options);
}

export function timeToHHMMSS(time: number): string {
  const seconds = Math.floor((time / 1000) % 60);
  const minutes = Math.floor((time / (1000 * 60)) % 60);
  const hours = Math.floor((time / (1000 * 60 * 60)) % 24);
  const formattedTime = `${hours.toString().padStart(2, '0')}:${minutes.toString().padStart(2, '0')}:${seconds.toString().padStart(2, '0')}`;
  return formattedTime;
}

export function isPatternValid(pattern: string): true | Error {
  try {
    new RegExp(pattern);
    return true;
  } catch (e) {
    return e as Error;
  }
}

export function defer<T>(fn: () => T): Promise<T> {
  return new Promise((resolve) => setTimeout(() => resolve(fn()), 0));
}

/**
 * Like `Promise.all`, but waits for every promise to settle before rethrowing
 * the first rejection. A task's parallel reads then never outlive the task:
 * with `Promise.all`, one failure would end the run while sibling requests
 * were still pending.
 */
export async function allOrFirstError<T>(promises: Iterable<Promise<T>>): Promise<T[]> {
  const results = await Promise.allSettled(promises);
  const failed = results.find((result): result is PromiseRejectedResult => result.status === 'rejected');
  if (failed) throw failed.reason;
  return results.map((result) => (result as PromiseFulfilledResult<T>).value);
}
