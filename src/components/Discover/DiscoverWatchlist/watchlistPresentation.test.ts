import { MediaStatus } from '@server/constants/media';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { describe, it } from 'node:test';
// Client unit tests execute under the server test tsconfig, which has no @app alias.
// eslint-disable-next-line no-relative-import-paths/no-relative-import-paths
import { resolveTitleCardRequestActionLabel } from '../../TitleCard/requestActionLabel';
// eslint-disable-next-line no-relative-import-paths/no-relative-import-paths
import { buildTitleCardStateIndicators } from '../../TitleCard/stateIndicators';
import {
  WATCHLIST_PREFERENCE_KEY,
  defaultWatchlistPreferences,
  getWatchlistPreferenceKey,
  isVerifiedLocalWatchlistSource,
  normalizeWatchlistGenre,
  readWatchlistPreferences,
  resolveEligibleWatchlistOwner,
  resolveWatchlistPreferences,
} from './preferences';

describe('Watchlist presentation preferences', () => {
  it('normalizes exact genre IDs and rejects invalid stored or URL filters', () => {
    assert.equal(normalizeWatchlistGenre('35,16,35'), '16,35');
    assert.equal(normalizeWatchlistGenre('0,35'), undefined);
    assert.equal(normalizeWatchlistGenre('35,foo'), undefined);
    assert.equal(normalizeWatchlistGenre('9007199254740992'), undefined);
    assert.equal(
      readWatchlistPreferences(JSON.stringify({ genre: '35,16,35' })).genre,
      '16,35'
    );
    assert.equal(
      resolveWatchlistPreferences({
        stored: defaultWatchlistPreferences,
        queryGenre: '35,16',
      }).genre,
      '16,35'
    );
  });

  it('only activates genre queries after the matching local source is verified', () => {
    const local = {
      endpoint: '/api/v1/discover/watchlist',
      owner: 'me',
      source: 'local' as const,
    };
    assert.equal(
      isVerifiedLocalWatchlistSource(null, local.endpoint, 'me'),
      false
    );
    assert.equal(
      isVerifiedLocalWatchlistSource(local, local.endpoint, 'me'),
      true
    );
    assert.equal(
      isVerifiedLocalWatchlistSource(local, local.endpoint, 'all'),
      false
    );
    assert.equal(
      isVerifiedLocalWatchlistSource(
        { ...local, source: 'plex' },
        local.endpoint,
        'me'
      ),
      false
    );
  });
  it('uses a versioned key and safe defaults for stale or invalid storage', () => {
    assert.equal(WATCHLIST_PREFERENCE_KEY, 'watchlist-presentation-v1');
    assert.equal(
      getWatchlistPreferenceKey(7),
      'watchlist-presentation-v1:user-7'
    );
    assert.notEqual(getWatchlistPreferenceKey(7), getWatchlistPreferenceKey(8));
    assert.deepEqual(
      readWatchlistPreferences(null),
      defaultWatchlistPreferences
    );
    assert.deepEqual(
      readWatchlistPreferences('{broken'),
      defaultWatchlistPreferences
    );
    assert.deepEqual(
      readWatchlistPreferences(
        JSON.stringify({ category: 'anime', sort: 'release_date' })
      ),
      defaultWatchlistPreferences
    );
    assert.equal(
      readWatchlistPreferences(JSON.stringify({ category: 'documentary' }))
        .category,
      'documentary'
    );
  });

  it('lets each valid explicit URL value override the stored preference', () => {
    assert.deepEqual(
      resolveWatchlistPreferences({
        queryCategory: 'animation',
        queryOwner: 'all',
        querySort: 'title_desc',
        queryWatched: 'watched',
        stored: {
          owner: 'me',
          category: 'movies',
          sort: 'added_asc',
          watched: 'not_watched',
          libraryStatus: 'absent',
        },
      }),
      {
        owner: 'all',
        category: 'animation',
        sort: 'title_desc',
        watched: 'watched',
        libraryStatus: 'absent',
      }
    );
    assert.deepEqual(
      resolveWatchlistPreferences({
        queryCategory: 'invalid',
        queryOwner: 'invalid',
        querySort: 'invalid',
        queryWatched: 'invalid',
        stored: {
          owner: '42',
          category: 'series',
          sort: 'added_asc',
          watched: 'all',
          libraryStatus: 'archived',
        },
      }),
      {
        owner: '42',
        category: 'series',
        sort: 'added_asc',
        watched: 'all',
        libraryStatus: 'archived',
      }
    );
    assert.equal(
      resolveWatchlistPreferences({
        queryCategory: 'documentary',
        stored: defaultWatchlistPreferences,
      }).category,
      'documentary'
    );
  });

  it('round-trips Library Status and defaults stale preferences to Absent', () => {
    assert.equal(defaultWatchlistPreferences.libraryStatus, 'absent');
    assert.equal(
      readWatchlistPreferences(JSON.stringify({ libraryStatus: 'active' }))
        .libraryStatus,
      'active'
    );
    assert.equal(
      readWatchlistPreferences(JSON.stringify({ libraryStatus: 'missing' }))
        .libraryStatus,
      'absent'
    );
    assert.equal(
      resolveWatchlistPreferences({
        queryLibraryStatus: 'any',
        stored: defaultWatchlistPreferences,
      }).libraryStatus,
      'any'
    );
  });

  it('falls back safely when a persisted owner is deleted or excluded', () => {
    assert.equal(resolveEligibleWatchlistOwner('42', ['all', 'me', '7']), 'me');
    assert.equal(resolveEligibleWatchlistOwner('42', ['all', '7']), 'all');
    assert.equal(resolveEligibleWatchlistOwner('7', ['all', 'me', '7']), '7');
  });
});

describe('Watchlist page and navigation integration', () => {
  const page = readFileSync(path.join(__dirname, 'index.tsx'), 'utf8');
  const navigation = readFileSync(
    path.join(__dirname, '../../Layout/navigationConfig.ts'),
    'utf8'
  );
  const mobile = readFileSync(
    path.join(__dirname, '../../Layout/MobileMenu/index.tsx'),
    'utf8'
  );
  const listView = readFileSync(
    path.join(__dirname, '../../Common/ListView/index.tsx'),
    'utf8'
  );
  const titleCard = readFileSync(
    path.join(__dirname, '../../TitleCard/index.tsx'),
    'utf8'
  );
  const watchlistIcon = readFileSync(
    path.join(__dirname, '../../TitleCard/WatchlistIcon.tsx'),
    'utf8'
  );
  const statusBadgeMini = readFileSync(
    path.join(__dirname, '../../Common/StatusBadgeMini/index.tsx'),
    'utf8'
  );
  const actionStateGrid = readFileSync(
    path.join(__dirname, '../../TitleCard/ActionStateGrid.tsx'),
    'utf8'
  );
  const cornerBadge = readFileSync(
    path.join(__dirname, '../../TitleCard/CornerBadge.tsx'),
    'utf8'
  );
  const libraryEngagement = readFileSync(
    path.join(__dirname, '../../Library/LibraryEngagement.tsx'),
    'utf8'
  );
  const movieDetails = readFileSync(
    path.join(__dirname, '../../MovieDetails/index.tsx'),
    'utf8'
  );
  const tvDetails = readFileSync(
    path.join(__dirname, '../../TvDetails/index.tsx'),
    'utf8'
  );
  const permissions = readFileSync(
    path.join(
      __dirname,
      '../../UserProfile/UserSettings/UserPermissions/index.tsx'
    ),
    'utf8'
  );
  const bulkEdit = readFileSync(
    path.join(__dirname, '../../UserList/BulkEditModal.tsx'),
    'utf8'
  );

  it('keeps profile routes and applies local-only controls on the dedicated page', () => {
    assert.match(page, /router\.pathname === '\/discover\/watchlist'/);
    assert.match(page, /router\.pathname\.startsWith\('\/profile'\)/);
    assert.match(page, /router\.query\.userId/);
    assert.match(page, /firstResultData\?\.supportsPresentation/);
    assert.match(page, /firstResultData\.hasUnclassifiedItems/);
    assert.match(page, /getWatchlistPreferenceKey\(currentUser\.id\)/);
    assert.match(page, /MediaTypeFilter/);
    assert.match(page, /value: 'animation'/);
    assert.match(page, /value: 'documentary'/);
    assert.ok(
      page.indexOf("value: 'animation'") < page.indexOf("value: 'documentary'")
    );
    assert.match(page, /value="added_desc"/);
    assert.match(page, /value="added_asc"/);
    assert.match(page, /value="title_asc"/);
    assert.match(page, /value="title_desc"/);
    assert.match(page, /value="not_watched"/);
    assert.match(page, /value="watched"/);
    assert.match(page, /firstResultData\.supportsWatchState/);
    assert.match(page, /firstResultData\.supportsLibraryStatus/);
    assert.match(page, /value="any"/);
    assert.match(page, /value="absent"/);
    assert.match(page, /value="active"/);
    assert.match(page, /value="archived"/);
    assert.match(page, /libraryStatusUnavailable/);
    assert.match(page, /Permission\.WATCHLIST_VIEW/);
    assert.match(page, /includeInUserMetrics=true/);
    assert.match(page, /value: 'all'/);
    assert.match(page, /value: 'me'/);
    assert.doesNotMatch(page, /<UserSelector/);
    assert.doesNotMatch(page, /AsyncSelect/);
    assert.doesNotMatch(page, /ownerMode|specificUser/);
    assert.match(page, /sort=displayname&sortDirection=asc/);
    assert.match(page, /localStorage\.setItem/);
    assert.match(page, /w-48 max-w-full/);
    assert.match(page, /relative z-50/);
    assert.match(page, /filter\(\(\{ id \}\) => id !== currentUser\?\.id\)/);
    assert.match(page, /const preferencesReady =/);
    assert.match(page, /preferencesReady[\s\S]*?\/watchlist`[\s\S]*?: null/);
    assert.match(
      page,
      /canViewOthers && !eligibleUsers && !eligibleUsersError/
    );
    assert.match(page, /const eligibleOwner = canViewOthers/);
    assert.ok(
      page.indexOf('value="all"') < page.indexOf('value="not_watched"')
    );
    assert.ok(
      page.indexOf('value="not_watched"') < page.indexOf('value="watched"')
    );
  });

  it('places the metrics inclusion control on the native permissions form', () => {
    assert.match(permissions, /includeInUserMetrics/);
    assert.match(permissions, /Include in user metrics/);
    assert.doesNotMatch(permissions, /Include this account in user metrics\./);
    assert.match(permissions, /font-medium text-white/);
    assert.match(permissions, /type="checkbox"/);
  });

  it('uses one native boolean checkbox for bulk metrics updates', () => {
    assert.match(bulkEdit, /includeInUserMetrics/);
    assert.match(bulkEdit, /id="bulkIncludeInUserMetrics"/);
    assert.match(bulkEdit, /type="checkbox"/);
    assert.match(bulkEdit, /includeInUserMetrics,\s*\}\);/);
    assert.match(
      bulkEdit,
      /selectedUsers\.every\(\(user\) => user\.includeInUserMetrics\)/
    );
    assert.equal((bulkEdit.match(/type="checkbox"/g) ?? []).length, 1);
    assert.doesNotMatch(
      bulkEdit,
      /applyMetricsSetting|applyBulkIncludeInUserMetrics|metricsUnchanged|<select/
    );
  });

  it('never hides Watchlist membership because of availability or request state', () => {
    assert.match(
      page,
      /hideAvailable: false,[\s\S]*?hideBlocklisted: false,[\s\S]*?hideRequested: false/
    );
    assert.match(page, /plexItems=\{titles\}/);
  });

  it('restores bounded infinite pages without a custom scroll manager', () => {
    assert.match(page, /getInitialWatchlistPageCount/);
    assert.match(page, /retainWatchlistPageCount/);
    assert.match(page, /retainedWatchlistPreferenceStates/);
    assert.match(page, /initialSize: initialPageCount/);
    assert.match(page, /setPageCount\(DEFAULT_DISCOVER_PAGE_COUNT\)/);
    assert.doesNotMatch(page, /window\.scrollTo|setTimeout/);
  });

  it('renders the filtered API total only for the active query', () => {
    assert.match(page, /firstResultData\.totalResults/);
    assert.match(page, /filteredTotal\?\.queryIdentity === queryIdentity/);
    assert.match(page, /<WatchlistItemCount/);
    assert.match(page, /setFilteredTotal\(null\)/);
  });

  it('renders completion and the shared owner avatar without provider reads', () => {
    assert.match(listView, /watchState=\{title\.watchState\}/);
    assert.match(titleCard, /buildTitleCardStateIndicators/);
    assert.match(titleCard, /data-testid="title-card-classification-state"/);
    assert.match(titleCard, /data-testid="title-card-owner-region"/);
    assert.match(titleCard, /<UserAvatar user=\{watchlistOwner\} \/>/);
    assert.match(
      titleCard,
      /pointer-events-auto[\s\S]*?data-testid="title-card-owner-region"/
    );
    assert.match(
      titleCard,
      /className="pointer-events-auto col-start-1 row-start-3 flex min-w-0 items-center self-end justify-self-start leading-none"[\s\S]*?data-testid="title-card-owner-region"/
    );
    assert.match(
      titleCard,
      /className="pointer-events-none absolute inset-0 z-30 p-2"[\s\S]*?data-testid="title-card-corner-frame"/
    );
    assert.match(
      libraryEngagement,
      /<Tooltip[\s\S]*?content=\{user\.displayName\}/
    );
    assert.match(
      libraryEngagement,
      /tooltipConfig=\{\{ trigger: \['hover', 'focus'\] \}\}/
    );
    assert.match(libraryEngagement, /type="avatar"/);
    assert.match(libraryEngagement, /<UserCircleIcon/);
    assert.match(
      libraryEngagement,
      /tabIndex=\{showTooltip \? 0 : undefined\}/
    );
    assert.match(libraryEngagement, /focus-visible:ring-indigo-400/);
    assert.doesNotMatch(titleCard, /CheckCircleIcon/);
    assert.match(
      listView,
      /watchlistOwner=\{[\s\S]*?showWatchlistOwner \? title\.requestedBy : undefined/
    );
    assert.doesNotMatch(titleCard, /tone="owner"|watchlistOwnerName/);
    assert.doesNotMatch(listView, /api\/v1\/.*jellyfin/i);
  });

  it('builds a dense availability-then-Watched state indicator list', () => {
    const states = (
      currentStatus: MediaStatus | undefined,
      watchState: 'watched' | 'not_watched' | 'unknown' | undefined
    ) =>
      buildTitleCardStateIndicators({ currentStatus, watchState }).map(
        ({ status }) => status
      );

    assert.deepEqual(states(MediaStatus.AVAILABLE, undefined), [
      MediaStatus.AVAILABLE,
    ]);
    assert.deepEqual(states(MediaStatus.PARTIALLY_AVAILABLE, undefined), [
      MediaStatus.PARTIALLY_AVAILABLE,
    ]);
    assert.deepEqual(states(MediaStatus.DELETED, undefined), [
      MediaStatus.DELETED,
    ]);
    assert.deepEqual(states(undefined, 'watched'), ['watched']);
    assert.deepEqual(states(MediaStatus.AVAILABLE, 'watched'), [
      MediaStatus.AVAILABLE,
      'watched',
    ]);
    assert.deepEqual(states(MediaStatus.PARTIALLY_AVAILABLE, 'watched'), [
      MediaStatus.PARTIALLY_AVAILABLE,
      'watched',
    ]);
    assert.deepEqual(states(MediaStatus.DELETED, 'watched'), [
      MediaStatus.DELETED,
      'watched',
    ]);
    assert.deepEqual(states(MediaStatus.AVAILABLE, 'not_watched'), [
      MediaStatus.AVAILABLE,
    ]);
    assert.deepEqual(states(MediaStatus.AVAILABLE, 'unknown'), [
      MediaStatus.AVAILABLE,
    ]);
    assert.deepEqual(states(MediaStatus.UNKNOWN, undefined), []);
  });

  it('uses the shared mini-state primitive for availability and Watched icons', () => {
    assert.match(
      statusBadgeMini,
      /case MediaStatus\.AVAILABLE:[\s\S]*?indicatorIcon = <CheckCircleIcon \/>/
    );
    assert.match(
      statusBadgeMini,
      /case MediaStatus\.PARTIALLY_AVAILABLE:[\s\S]*?indicatorIcon = <MinusSmallIcon \/>/
    );
    assert.match(
      statusBadgeMini,
      /case MediaStatus\.DELETED:[\s\S]*?indicatorIcon = <TrashIcon \/>/
    );
    assert.match(
      statusBadgeMini,
      /case 'watched':[\s\S]*?indicatorIcon = <PlayIcon \/>/
    );
    assert.match(
      statusBadgeMini,
      /case 'watched':[\s\S]*?bg-cyan-500\/80[\s\S]*?indicatorIcon = <PlayIcon \/>/
    );
    assert.match(statusBadgeMini, /data-state-indicator=\{indicatorName\}/);
    assert.match(statusBadgeMini, /role=\{label \? 'img' : undefined\}/);
    assert.match(statusBadgeMini, /<Tooltip content=\{label\}>/);
    assert.doesNotMatch(statusBadgeMini, /<button|<a\s/i);
  });

  it('keeps classification, ordered states, and owner in independent regions', () => {
    assert.match(titleCard, /data-testid="title-card-classification-state"/);
    assert.match(titleCard, /globalMessages\.movie/);
    assert.match(titleCard, /globalMessages\.tvshow/);
    assert.match(titleCard, /rightSideStates = stateIndicators[\s\S]*?\.map/);
    assert.match(titleCard, /status=\{indicator\.status\}/);
    assert.match(titleCard, /indicator\.id === 'watched'/);
    assert.match(titleCard, /intl\.formatMessage\(messages\.watched\)/);
    assert.match(
      titleCard,
      /<ActionStateGrid\s+actions=\{rightSideActions\}\s+states=\{rightSideStates\}/
    );
    assert.match(actionStateGrid, /data-action-slot=\{action\.id\}/);
    assert.match(actionStateGrid, /data-state-slot=\{state\.id\}/);
    assert.match(actionStateGrid, /grid-cols-\[1\.75rem_1\.75rem\]/);
    assert.match(actionStateGrid, /auto-rows-\[1\.75rem\]/);
    assert.match(titleCard, /watchlistOwner/);
    assert.match(titleCard, /data-testid="title-card-corner-frame"/);
    assert.match(
      titleCard,
      /grid-cols-\[minmax\(0,1fr\)_auto\] grid-rows-\[auto_1fr_auto\]/
    );
    assert.match(titleCard, /data-testid="title-card-action-state-region"/);
    assert.match(titleCard, /data-testid="title-card-owner-region"/);
    assert.match(titleCard, /data-testid="title-card-request-region"/);
    assert.match(
      cornerBadge,
      /inline-flex max-w-full items-center self-start rounded-md bg-gray-900\/90 px-2 py-1 text-center text-xs font-medium shadow-md/
    );
    assert.match(cornerBadge, /movie: 'text-blue-400'/);
    assert.match(cornerBadge, /series: 'text-purple-400'/);
    assert.doesNotMatch(
      cornerBadge,
      /owner|bg-(?:blue|purple)|border-(?:blue|purple)|rounded-(?:full|tl-|tr-|bl-|br-)/
    );
    assert.match(
      titleCard,
      /className="col-start-1 row-start-1 flex min-w-0 self-start justify-self-start"[\s\S]*?data-testid="title-card-classification-state"/
    );
    assert.match(
      titleCard,
      /data-testid="title-card-corner-frame"[\s\S]*?data-testid="title-card-classification-state"[\s\S]*?data-testid="title-card-action-state-region"[\s\S]*?data-testid="title-card-owner-region"[\s\S]*?data-testid="title-card-request-region"/
    );
    assert.doesNotMatch(
      titleCard,
      /<Badge badgeType="success">[\s\S]*?messages\.watched/
    );
  });

  it('uses one invariant Watchlist action slot for outline and solid bookmarks', () => {
    const descriptorStart = titleCard.indexOf('const watchlistAction =');
    const descriptorEnd = titleCard.indexOf(
      'const canAddToBlocklist',
      descriptorStart
    );
    const watchlistSlotStart = titleCard.indexOf(
      "id: 'watchlist'",
      descriptorEnd
    );
    const watchlistSlotEnd = titleCard.indexOf(
      "id: 'blocklist'",
      watchlistSlotStart
    );
    const descriptor = titleCard.slice(descriptorStart, descriptorEnd);
    const watchlistSlot = titleCard.slice(watchlistSlotStart, watchlistSlotEnd);

    assert.ok(descriptorStart >= 0);
    assert.ok(descriptorEnd > descriptorStart);
    assert.ok(watchlistSlotStart > descriptorEnd);
    assert.ok(watchlistSlotEnd > watchlistSlotStart);
    assert.doesNotMatch(descriptor, /<WatchlistIcon/);
    assert.match(
      titleCard,
      /toggleWatchlist \? 'text-\[#C0C0C0\]' : 'text-\[#FFC107\]'/
    );
    assert.match(descriptor, /onClick: onClickWatchlistBtn/);
    assert.match(descriptor, /onClick: onClickDeleteWatchlistBtn/);
    assert.equal((watchlistSlot.match(/<Button/g) ?? []).length, 1);
    assert.match(watchlistSlot, /content=\{watchlistAction\.label\}/);
    assert.match(watchlistSlot, /aria-label=\{watchlistAction\.label\}/);
    assert.match(watchlistSlot, /onClick=\{watchlistAction\.onClick\}/);
    assert.match(watchlistSlot, /<WatchlistIcon/);
    assert.match(watchlistSlot, /isWatchlisted=\{!toggleWatchlist\}/);
    assert.match(watchlistSlot, /className=\{watchlistIconClassName\}/);
  });

  it('uses accessible bookmarks on cards and details pages', () => {
    assert.match(titleCard, /aria-label=\{watchlistAction\.label\}/);
    assert.match(titleCard, /WatchlistIcon/);
    assert.doesNotMatch(titleCard, /StarIcon/);
    assert.match(watchlistIcon, /BookmarkIcon as BookmarkIconOutline/);
    assert.match(watchlistIcon, /BookmarkIcon as BookmarkIconSolid/);
    assert.match(watchlistIcon, /isWatchlisted \? BookmarkIconSolid/);
    assert.match(titleCard, /messages\.addToWatchList/);
    assert.match(titleCard, /messages\.removeFromWatchList/);
    for (const source of [movieDetails, tvDetails]) {
      assert.match(source, /aria-label=\{intl\.formatMessage\(/);
      assert.match(source, /WatchlistIcon/);
      assert.match(source, /isWatchlisted=\{false\}/);
      assert.match(source, /className="text-\[#C0C0C0\]"/);
      assert.match(source, /className="text-\[#FFC107\]"/);
      assert.doesNotMatch(source, /StarIcon/);
      assert.doesNotMatch(source, /MinusCircleIcon/);
    }
  });

  it('keeps Watchlist and Blocklist actions compact and accessible', () => {
    assert.match(titleCard, /!rounded-full !border-0 !bg-transparent !p-0/);
    assert.match(titleCard, /hover:!bg-transparent/);
    assert.match(titleCard, /focus-visible:!ring-2/);
    assert.match(titleCard, /hover:!border-0/);
    assert.match(titleCard, /globalMessages\.addToBlocklist/);
    assert.match(titleCard, /globalMessages\.removefromBlocklist/);
    assert.match(titleCard, /<NoSymbolIcon/);
    assert.match(titleCard, /<EyeIcon/);
    assert.match(
      titleCard,
      /currentStatus !== MediaStatus\.PROCESSING[\s\S]*?currentStatus !== MediaStatus\.AVAILABLE[\s\S]*?currentStatus !== MediaStatus\.PARTIALLY_AVAILABLE[\s\S]*?currentStatus !== MediaStatus\.PENDING/
    );
    assert.ok(
      titleCard.indexOf("id: 'watchlist'") <
        titleCard.indexOf("id: 'blocklist'")
    );
    assert.match(titleCard, /aria-label=\{watchlistAction\.label\}/);
    assert.match(titleCard, /aria-label=\{blocklistAction\.label\}/);
  });

  it('uses the existing Request modal flow from an accessible compact action', () => {
    assert.equal(
      resolveTitleCardRequestActionLabel(undefined, 'Request'),
      'Request'
    );
    assert.equal(resolveTitleCardRequestActionLabel('View', 'Request'), 'View');
    assert.match(titleCard, /<Tooltip content=\{resolvedRequestActionLabel\}>/);
    assert.match(titleCard, /aria-label=\{resolvedRequestActionLabel\}/);
    assert.match(titleCard, /setShowRequestModal\(true\)/);
    assert.match(titleCard, /data-testid="title-card-request-region"/);
    assert.match(titleCard, /<RequestIconButton/);
    assert.match(titleCard, /z-40 !h-8 !w-8 !p-1\.5/);
    assert.doesNotMatch(titleCard, /!bg-orange-500\/90/);
    assert.doesNotMatch(titleCard, /className="h-7 w-full"/);
  });

  it('keeps card navigation on canonical typed TMDB routes', () => {
    assert.match(titleCard, /mediaType === 'movie'/);
    assert.match(titleCard, /`\/movie\/\$\{id\}`/);
    assert.match(titleCard, /`\/tv\/\$\{id\}`/);
    assert.match(listView, /id=\{title\.tmdbId\}/);
    assert.match(listView, /type=\{title\.mediaType\}/);
  });

  it('adds desktop and mobile Watchlist navigation while retaining Requests', () => {
    assert.match(navigation, /href: '\/discover\/watchlist'/);
    assert.match(navigation, /href: '\/requests'/);
    assert.match(mobile, /data-testid=\{`mobile-menu-\$\{link\.id\}`\}/);
    assert.match(mobile, /getBottomNavigationDestinations/);
  });
});
