import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { mergeGenreOptions, selectedGenreOptions } from './mergeGenreOptions';

describe('Watchlist combined genre options', () => {
  it('merges exact IDs, preserves similarly named distinct IDs, and combines conflicting labels', () => {
    assert.deepEqual(
      mergeGenreOptions(
        [
          { id: 35, name: 'Comedy' },
          { id: 16, name: 'Animation' },
        ],
        [
          { id: 35, name: 'Comedie' },
          { id: 116, name: 'Animation' },
        ]
      ),
      [
        { id: 16, name: 'Animation' },
        { id: 116, name: 'Animation' },
        { id: 35, name: 'Comedy / Comedie' },
      ]
    );
  });

  it('keeps selected IDs removable after switching to a category whose source lacks them', () => {
    assert.deepEqual(
      selectedGenreOptions(
        '878,16',
        [{ id: 16, name: 'Animation' }],
        (id) => `Genre ${id}`
      ),
      [
        { label: 'Genre 878', value: 878 },
        { label: 'Animation', value: 16 },
      ]
    );
  });
});
