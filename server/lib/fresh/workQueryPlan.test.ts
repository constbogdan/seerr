import FreshWork from '@server/entity/FreshWork';
import { createFixtureDatabase } from '@server/test/freshFixtures';
import assert from 'node:assert/strict';
import { it } from 'node:test';

it('compares active work lookup plans on a history-heavy SQLite fixture', async () => {
  const database = await createFixtureDatabase();
  try {
    // Reconstruct the pre-migration plan in this disposable in-memory database.
    await database.query('DROP INDEX "IDX_fresh_work_active_due"');
    const repository = database.getRepository(FreshWork);
    for (let start = 1; start <= 1000; start += 40)
      await repository.insert(
        Array.from({ length: Math.min(40, 1001 - start) }, (_, offset) => {
          const id = start + offset;
          return new FreshWork({
            sourceKey: 'fixture',
            groupKey: `group-${id}`,
            mediaType: 'movie',
            title: `Fixture ${id}`,
            sourceTitle: `Fixture ${id}`,
            firstObservedAt: new Date(
              id <= 995 ? '2025-01-01T00:00:00Z' : '2026-12-01T00:00:00Z'
            ),
          });
        })
      );
    await database.query('ANALYZE');
    const sql = `SELECT id FROM fresh_work WHERE "sourceKey" = ? AND outcome IN (?, ?) AND "firstObservedAt" >= ? AND "firstObservedAt" <= ? AND ("nextAttemptAt" IS NULL OR "nextAttemptAt" <= ?) ORDER BY "firstObservedAt", id LIMIT 100`;
    const args = [
      'fixture',
      'pending',
      'retry',
      '2026-11-25 00:00:00',
      '2026-12-25 00:00:00',
      '2026-12-25 00:00:00',
    ];
    const before = await database.query('EXPLAIN QUERY PLAN ' + sql, args);
    await database.query(
      'CREATE INDEX "test_active_due" ON "fresh_work" ("sourceKey", "outcome", "firstObservedAt", "id")'
    );
    await database.query('ANALYZE');
    const after = await database.query('EXPLAIN QUERY PLAN ' + sql, args);
    assert.ok(
      after.some(
        (row: { detail: string }) =>
          row.detail.includes('test_active_due') &&
          row.detail.includes('firstObservedAt')
      ),
      JSON.stringify(after)
    );
    assert.equal((await database.query(sql, args)).length, 5);
    process.stdout.write(
      JSON.stringify({
        workPlanBefore: before.map((row: { detail: string }) => row.detail),
        workPlanAfter: after.map((row: { detail: string }) => row.detail),
      }) + '\n'
    );
  } finally {
    await database.destroy();
  }
});
