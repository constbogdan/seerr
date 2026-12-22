/** Public catalog metadata only; never place user, request or membership state here. */
export type CatalogIdentity = { mediaType: 'movie' | 'tv'; tmdbId: number };

export type CatalogMetadata = {
  identity: CatalogIdentity;
  provider: 'tmdb';
  locale: string;
  title: string | null;
  originalTitle: string | null;
  overview: string | null;
  date: string | null;
  originalLanguage: string | null;
  genreIds: number[] | null;
  genreNames: string[] | null;
  voteAverage: number | null;
  voteCount: number | null;
  popularity: number | null;
  posterPath: string | null;
  backdropPath: string | null;
  originCountries: string[] | null;
  adult: boolean | null;
  video: boolean | null;
};

export type CatalogField = Exclude<
  keyof CatalogMetadata,
  'identity' | 'provider' | 'locale'
>;
export type CatalogRow = {
  identity: CatalogIdentity;
  metadata?: CatalogMetadata | null;
};
export type CatalogSummaryProvider = {
  getMediaSummary(
    type: 'movie' | 'tv',
    id: number,
    signal?: AbortSignal,
    language?: string
  ): Promise<unknown>;
};

export const catalogKey = ({ mediaType, tmdbId }: CatalogIdentity): string =>
  `${mediaType}:${tmdbId}`;

export const validCatalogIdentity = (identity: CatalogIdentity): boolean =>
  (identity.mediaType === 'movie' || identity.mediaType === 'tv') &&
  Number.isSafeInteger(identity.tmdbId) &&
  identity.tmdbId > 0;

const text = (value: unknown): string | null =>
  typeof value === 'string' && value.trim() ? value : null;
const image = (value: unknown): string | null =>
  typeof value === 'string' &&
  /^\/[a-z\d._/-]+$/i.test(value) &&
  !value.startsWith('//') &&
  !value.includes('..')
    ? value
    : null;
const date = (value: unknown): string | null => {
  if (typeof value !== 'string' || !/^(?!0000)\d{4}-\d{2}-\d{2}$/.test(value))
    return null;
  const parsed = new Date(value);
  return !Number.isNaN(parsed.valueOf()) &&
    parsed.toISOString().slice(0, 10) === value
    ? value
    : null;
};
const genres = (value: unknown): number[] | null => {
  if (!Array.isArray(value)) return null;
  const ids = value.map((entry) =>
    typeof entry === 'object' && entry !== null ? entry.id : entry
  );
  return ids.every(
    (id) => typeof id === 'number' && Number.isSafeInteger(id) && id > 0
  )
    ? ids
    : null;
};
const nonnegative = (value: unknown): number | null =>
  typeof value === 'number' && Number.isFinite(value) && value >= 0
    ? value
    : null;

/** Accepts an existing TMDb list, base or full-detail observation, never fabricated IDs. */
export const mapCatalogMetadata = (
  identity: CatalogIdentity,
  locale: string,
  value: unknown
): CatalogMetadata | null => {
  if (
    !validCatalogIdentity(identity) ||
    typeof value !== 'object' ||
    value === null
  )
    return null;
  const input = value as Record<string, unknown>;
  if (
    input.id !== identity.tmdbId ||
    (input.media_type !== undefined && input.media_type !== identity.mediaType)
  )
    return null;
  const score = nonnegative(input.vote_average);
  const count = nonnegative(input.vote_count);
  return {
    identity,
    provider: 'tmdb',
    locale,
    title: text(identity.mediaType === 'movie' ? input.title : input.name),
    originalTitle: text(
      identity.mediaType === 'movie'
        ? input.original_title
        : input.original_name
    ),
    overview: text(input.overview),
    date: date(
      identity.mediaType === 'movie' ? input.release_date : input.first_air_date
    ),
    originalLanguage: text(input.original_language),
    genreIds: genres(input.genre_ids ?? input.genres),
    genreNames:
      Array.isArray(input.genres) &&
      genres(input.genres) !== null &&
      input.genres.every(
        (entry) =>
          typeof entry === 'object' &&
          entry !== null &&
          typeof entry.name === 'string' &&
          entry.name.trim()
      )
        ? input.genres.map((entry) => entry.name as string)
        : null,
    voteAverage: score !== null && score <= 10 ? score : null,
    voteCount: count !== null && Number.isSafeInteger(count) ? count : null,
    popularity: nonnegative(input.popularity),
    posterPath: image(input.poster_path),
    backdropPath: image(input.backdrop_path),
    originCountries:
      Array.isArray(input.origin_country) &&
      input.origin_country.every((value) => typeof value === 'string')
        ? input.origin_country
        : null,
    adult: typeof input.adult === 'boolean' ? input.adult : null,
    video: typeof input.video === 'boolean' ? input.video : null,
  };
};

/** Query facts and presentation are independent views of the same observation. */
export const catalogQueryFacts = (metadata: CatalogMetadata) => ({
  genreIds: metadata.genreIds,
  originalLanguage: metadata.originalLanguage,
  voteAverage: metadata.voteAverage,
  voteCount: metadata.voteCount,
  isAnimation: metadata.genreIds?.includes(16) ?? null,
  isDocumentary: metadata.genreIds?.includes(99) ?? null,
});

/** Use an existing images payload or explicitly request one for a selected header. */
export const resolveCatalogLogo = async (
  identity: CatalogIdentity,
  locale: string,
  provider: {
    getMediaImages(
      type: 'movie' | 'tv',
      id: number,
      language: string,
      signal?: AbortSignal
    ): Promise<unknown>;
  },
  options: { images?: unknown; signal?: AbortSignal } = {}
): Promise<{ path: string; language: string | null } | null> => {
  if (!validCatalogIdentity(identity)) return null;
  const raw =
    options.images ??
    (await provider.getMediaImages(
      identity.mediaType,
      identity.tmdbId,
      locale,
      options.signal
    ));
  if (typeof raw !== 'object' || raw === null) return null;
  const payload = raw as { id?: unknown; logos?: unknown };
  if (payload.id !== identity.tmdbId || !Array.isArray(payload.logos))
    return null;
  const languages = [
    ...new Set([locale.split('-')[0].toLowerCase(), 'en', null]),
  ];
  for (const language of languages) {
    for (const entry of payload.logos) {
      if (typeof entry !== 'object' || entry === null) continue;
      const logo = entry as { iso_639_1?: unknown; file_path?: unknown };
      const path = image(logo.file_path);
      if (logo.iso_639_1 === language && path) return { path, language };
    }
  }
  return null;
};

const localized = new Set<CatalogField>([
  'title',
  'overview',
  'genreNames',
  'posterPath',
  'backdropPath',
]);
const fields: CatalogField[] = [
  'title',
  'originalTitle',
  'overview',
  'date',
  'originalLanguage',
  'genreIds',
  'genreNames',
  'voteAverage',
  'voteCount',
  'popularity',
  'posterPath',
  'backdropPath',
  'originCountries',
  'adult',
  'video',
];

/** A bounded page: identical typed identities share work, but rows and order survive. */
export const enrichCatalogPage = async (
  rows: CatalogRow[],
  provider: CatalogSummaryProvider,
  options: {
    locale: string;
    required: readonly CatalogField[];
    timeoutMs: number;
    concurrency?: number;
    signal?: AbortSignal;
    onFailure?: (identity: CatalogIdentity, error: unknown) => void;
  }
): Promise<(CatalogMetadata | null)[]> => {
  if (
    !Number.isFinite(options.timeoutMs) ||
    options.timeoutMs < 0 ||
    (options.concurrency !== undefined &&
      (!Number.isInteger(options.concurrency) || options.concurrency < 1))
  ) {
    throw new Error('Invalid catalog enrichment limits');
  }
  const controller = new AbortController();
  const cancel = () => controller.abort();
  options.signal?.addEventListener('abort', cancel, { once: true });
  if (options.signal?.aborted) cancel();
  const result = rows.map((row) => {
    if (
      !validCatalogIdentity(row.identity) ||
      !row.metadata ||
      catalogKey(row.identity) !== catalogKey(row.metadata.identity)
    )
      return null;
    if (row.metadata.locale === options.locale) return { ...row.metadata };
    return {
      ...row.metadata,
      locale: options.locale,
      title: null,
      overview: null,
      genreNames: null,
      posterPath: null,
      backdropPath: null,
    };
  });
  const groups = new Map<string, number[]>();
  rows.forEach((row, i) => {
    if (!validCatalogIdentity(row.identity)) return;
    const key = catalogKey(row.identity);
    const indices = groups.get(key);
    if (indices) indices.push(i);
    else groups.set(key, [i]);
  });
  // Reuse already supplied observations for the same typed title, without
  // replacing any row's own non-null source values.
  for (const indices of groups.values()) {
    let combined: CatalogMetadata | null = null;
    for (const i of indices) {
      const current = result[i];
      if (!current) continue;
      if (!combined) {
        combined = { ...current };
        continue;
      }
      for (const field of fields) {
        if (combined[field] == null)
          Object.assign(combined, { [field]: current[field] });
      }
    }
    if (combined) {
      for (const i of indices) {
        if (!result[i]) {
          result[i] = { ...combined };
          continue;
        }
        for (const field of fields) {
          if (result[i]![field] == null)
            Object.assign(result[i]!, { [field]: combined[field] });
        }
      }
    }
  }
  const pending = [...groups.values()].filter((indices) =>
    indices.some((i) =>
      options.required.some((field) => result[i]?.[field] == null)
    )
  );
  let cursor = 0;
  const worker = async () => {
    while (!controller.signal.aborted && cursor < pending.length) {
      const indices = pending[cursor++];
      const identity = rows[indices[0]].identity;
      try {
        const raw = await provider.getMediaSummary(
          identity.mediaType,
          identity.tmdbId,
          controller.signal,
          options.locale
        );
        if (controller.signal.aborted) continue;
        const fetched = mapCatalogMetadata(identity, options.locale, raw);
        if (!fetched) continue;
        indices.forEach((i) => {
          const current = result[i];
          if (!current) {
            result[i] = { ...fetched };
            return;
          }
          for (const field of fields) {
            if (
              current[field] == null &&
              (!localized.has(field) || current.locale === options.locale)
            ) {
              // Fields are independently normalized; assignment retains each field's runtime type.
              Object.assign(current, { [field]: fetched[field] });
            }
          }
        });
      } catch (error) {
        // A missing optional observation never removes a source row.
        // Callers such as Fresh may classify an exact provider 404 separately;
        // cancellation and deadlines are not permanent-absence evidence.
        if (!controller.signal.aborted && options.onFailure) {
          try {
            options.onFailure(identity, error);
          } catch {
            // An optional observer must not turn a provider failure into a page failure.
          }
        }
      }
    }
  };
  let timer: NodeJS.Timeout | undefined;
  const deadline = new Promise<void>((resolve) => {
    timer = setTimeout(
      () => {
        cancel();
        resolve();
      },
      Math.max(0, options.timeoutMs)
    );
    controller.signal.addEventListener('abort', () => resolve(), {
      once: true,
    });
    if (controller.signal.aborted) resolve();
  });
  try {
    await Promise.race([
      Promise.all(
        Array.from(
          {
            length: Math.min(4, options.concurrency ?? 3, pending.length),
          },
          worker
        )
      ),
      deadline,
    ]);
  } finally {
    if (timer) clearTimeout(timer);
    options.signal?.removeEventListener('abort', cancel);
    controller.abort();
  }
  return result;
};
