import { DbAwareColumn } from '@server/utils/DbColumnHelper';
import { Column, Entity, Index, PrimaryGeneratedColumn, Unique } from 'typeorm';

@Entity()
@Unique('UQ_fresh_discovery_event', [
  'sourceKey',
  'mediaType',
  'tmdbId',
  'eventKey',
])
@Index('IDX_fresh_discovery_feed', [
  'sourceKey',
  'discoveredAt',
  'mediaType',
  'tmdbId',
])
export default class FreshDiscovery {
  @PrimaryGeneratedColumn() public id: number;
  @Column({ type: 'varchar', length: 64 }) public sourceKey: string;
  @Column({ type: 'varchar', length: 8 }) public mediaType: 'movie' | 'tv';
  @Column({ type: 'int' }) public tmdbId: number;
  // Season numbers are source coordinates, not assertions about TMDB Seasons.
  @Column({ type: 'varchar', length: 32 }) public eventKey: string;
  @DbAwareColumn({ type: 'datetime' }) public discoveredAt: Date;
  @DbAwareColumn({ type: 'datetime' }) public visibleUntil: Date;
  @Column({ type: 'varchar', length: 300 }) public title: string;
  // Authoritative only on movie/series anchors, never on season events.
  @Column({ type: 'boolean', nullable: true }) public isAnimation:
    | boolean
    | null = null;
  @Column({ type: 'boolean', nullable: true }) public isDocumentary:
    | boolean
    | null = null;

  // Query evidence is stored only on movie/series anchors. A missing value is
  // unknown, not the presentation API's empty-list or zero fallback.
  @Column({
    type: 'text',
    nullable: true,
    transformer: {
      to: (value: number[] | null) =>
        value == null ? null : JSON.stringify(value),
      from: (value: string | null) =>
        value == null ? null : (JSON.parse(value) as number[]),
    },
  })
  public genreIds: number[] | null = null;
  @Column({ type: 'varchar', length: 16, nullable: true })
  public originalLanguage: string | null = null;
  @Column({ type: 'double precision', nullable: true })
  public voteAverage: number | null = null;
  @Column({
    type: 'bigint',
    nullable: true,
    transformer: {
      to: (value: number | null) => value,
      from: (value: string | number | null) =>
        value == null ? null : Number(value),
    },
  })
  public voteCount: number | null = null;
  @DbAwareColumn({ type: 'datetime', nullable: true })
  public metadataUpdatedAt: Date | null = null;
  // Orders incomplete provider observations without claiming complete freshness.
  @DbAwareColumn({ type: 'datetime', nullable: true })
  public metadataPartialObservedAt: Date | null = null;
  @Column({ type: 'boolean', nullable: true })
  public matchesContentFilters: boolean | null = null;
  @Column({ type: 'varchar', length: 64, nullable: true })
  public contentFilterFingerprint: string | null = null;
  @DbAwareColumn({ type: 'datetime', nullable: true })
  public metadataRetryAt: Date | null = null;
  @Column({ type: 'int', nullable: true })
  public metadataAttempts: number | null = null;
  @DbAwareColumn({ type: 'datetime', nullable: true })
  public metadataUnavailableAt: Date | null = null;

  constructor(init?: Partial<FreshDiscovery>) {
    Object.assign(this, init);
  }
}
