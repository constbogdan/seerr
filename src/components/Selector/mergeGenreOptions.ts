export interface GenreOption {
  id: number;
  name: string;
}

/** Preserve numeric TMDb identity, including distinct IDs with similar labels. */
export const mergeGenreOptions = (
  movies: GenreOption[],
  tv: GenreOption[]
): GenreOption[] => {
  const merged = new Map<number, GenreOption>();
  movies.forEach((genre) => merged.set(genre.id, genre));
  tv.forEach((genre) => {
    const movie = merged.get(genre.id);
    merged.set(genre.id, {
      ...genre,
      name:
        movie && movie.name !== genre.name
          ? `${movie.name} / ${genre.name}`
          : genre.name,
    });
  });
  return [...merged.values()].sort(
    (a, b) => a.name.localeCompare(b.name) || a.id - b.id
  );
};

export const selectedGenreOptions = (
  selected: string,
  available: GenreOption[],
  missingLabel: (id: number) => string
): { label: string; value: number }[] =>
  selected.split(',').map((rawId) => {
    const id = Number(rawId);
    const genre = available.find((entry) => entry.id === id);
    return { label: genre?.name ?? missingLabel(id), value: id };
  });
