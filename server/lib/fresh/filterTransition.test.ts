import {
  clearFreshFilterIncomplete,
  freshFilterReadIsCurrent,
  freshFilterReadRevision,
  markFreshFilterIncomplete,
  restoreFreshFilterTransition,
  runFreshFilterTransition,
} from '@server/lib/fresh/filterTransition';
import { freshSourceKey } from '@server/lib/fresh/normalize';
import { freshContentFilterFingerprint } from '@server/lib/fresh/queryFacts';
import { fixtureSettings } from '@server/test/freshFixtures';
import assert from 'node:assert/strict';
import { it } from 'node:test';

it('serializes saves and invalidates reads that overlap a transition', async () => {
  const before = freshFilterReadRevision();
  let release!: () => void;
  let started!: () => void;
  const entered = new Promise<void>((resolve) => (started = resolve));
  const gate = new Promise<void>((resolve) => (release = resolve));
  const order: number[] = [];
  const first = runFreshFilterTransition(async (guardReads) => {
    guardReads();
    started();
    order.push(1);
    await gate;
    order.push(2);
  });
  const second = runFreshFilterTransition(async () => {
    order.push(3);
  });
  await entered;
  assert.equal(freshFilterReadRevision(), undefined);
  assert.equal(freshFilterReadIsCurrent(before), false);
  release();
  await Promise.all([first, second]);
  assert.deepEqual(order, [1, 2, 3]);
  assert.equal(freshFilterReadIsCurrent(freshFilterReadRevision()), true);
});

it('releases the transition after a failed save', async () => {
  await assert.rejects(
    runFreshFilterTransition(async (guardReads) => {
      guardReads();
      throw new Error('fixture');
    })
  );
  assert.equal(freshFilterReadIsCurrent(freshFilterReadRevision()), true);
});

it('does not interrupt reads for an unrelated serialized settings save', async () => {
  let release!: () => void;
  let started!: () => void;
  const entered = new Promise<void>((resolve) => (started = resolve));
  const gate = new Promise<void>((resolve) => (release = resolve));
  const before = freshFilterReadRevision();
  const update = runFreshFilterTransition(async () => {
    started();
    await gate;
  });
  await entered;
  assert.equal(freshFilterReadIsCurrent(before), true);
  release();
  await update;
});

it('keeps reads unavailable until the matching incomplete transition recovers', () => {
  markFreshFilterIncomplete('fixture:one');
  assert.equal(freshFilterReadRevision(), undefined);
  clearFreshFilterIncomplete('fixture:other');
  assert.equal(freshFilterReadRevision(), undefined);
  clearFreshFilterIncomplete('fixture:one');
  assert.equal(freshFilterReadIsCurrent(freshFilterReadRevision()), true);
});

it('restores a pending transition from persisted settings after restart', () => {
  const restored = JSON.parse(
    JSON.stringify({ ...fixtureSettings, reclassificationPending: true })
  );
  restoreFreshFilterTransition(restored);
  assert.equal(freshFilterReadRevision(), undefined);
  clearFreshFilterIncomplete(
    `${freshSourceKey(restored)}:${freshContentFilterFingerprint(restored)}`
  );
  assert.equal(freshFilterReadIsCurrent(freshFilterReadRevision()), true);
});
