import type { FreshSettings } from '@server/lib/settings';
import { z } from 'zod';

export const freshContentFilterSchema = {
  excludeGenreIds: z
    .array(z.number().int().positive().max(Number.MAX_SAFE_INTEGER))
    .max(1000)
    .optional(),
  excludeOriginalLanguages: z
    .array(z.string().regex(/^[a-z]{2}$/))
    .max(300)
    .optional(),
  minimumTmdbScore: z.number().min(0).max(10).optional(),
  minimumTmdbVotes: z
    .number()
    .int()
    .nonnegative()
    .max(Number.MAX_SAFE_INTEGER)
    .optional(),
};

export const normalizeFreshContentFilters = (settings: FreshSettings) => {
  const value = z.object(freshContentFilterSchema).parse({
    excludeGenreIds: settings.excludeGenreIds,
    excludeOriginalLanguages: settings.excludeOriginalLanguages,
    minimumTmdbScore: settings.minimumTmdbScore,
    minimumTmdbVotes: settings.minimumTmdbVotes,
  });
  return {
    excludeGenreIds: [...new Set(value.excludeGenreIds ?? [])],
    excludeOriginalLanguages: [
      ...new Set(value.excludeOriginalLanguages ?? []),
    ],
    minimumTmdbScore: value.minimumTmdbScore ?? 0,
    minimumTmdbVotes: value.minimumTmdbVotes ?? 0,
  };
};
