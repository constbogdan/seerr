import { freshSourceKey } from '@server/lib/fresh/normalize';
import { freshContentFilterFingerprint } from '@server/lib/fresh/queryFacts';
import type { FreshSettings } from '@server/lib/settings';

/** Serialize administrative transitions and identify reads overlapping one. */
let tail: Promise<void> = Promise.resolve();
let pending = 0;
let revision = 0;
let incomplete: string | undefined;

export const freshFilterReadRevision = (): number | undefined =>
  pending || incomplete ? undefined : revision;

export const freshFilterReadIsCurrent = (value: number | undefined): boolean =>
  value !== undefined && pending === 0 && !incomplete && value === revision;

export const markFreshFilterIncomplete = (identity: string): void => {
  incomplete = identity;
  revision++;
};

export const restoreFreshFilterTransition = (settings: FreshSettings): void => {
  if (settings.reclassificationPending)
    markFreshFilterIncomplete(
      `${freshSourceKey(settings)}:${freshContentFilterFingerprint(settings)}`
    );
};

export const freshFilterNeedsRecovery = (): boolean => !!incomplete;

export const clearFreshFilterIncomplete = (identity: string): void => {
  if (incomplete === identity) {
    incomplete = undefined;
    revision++;
  }
};

export const runFreshFilterTransition = <T>(
  work: (guardReads: () => void) => Promise<T>
): Promise<T> => {
  let guarded = false;
  const guardReads = () => {
    if (!guarded) {
      guarded = true;
      pending++;
      revision++;
    }
  };
  const run = tail.then(() => work(guardReads));
  tail = run.then(
    () => undefined,
    () => undefined
  );
  return run.finally(() => {
    if (guarded) {
      pending--;
      revision++;
    }
  });
};
