const freshSettings = {
  enabled: true,
  baseUrl: 'http://autobrr.invalid:7474',
  filterId: 7,
  cachedFilterName: 'Fresh Movies & TV',
  freshVisibilityDays: 7,
  excludeGenreIds: [],
  excludeOriginalLanguages: [],
  minimumTmdbScore: 0,
  minimumTmdbVotes: 0,
  apiTokenConfigured: true,
};

describe('Fresh V2 settings', () => {
  beforeEach(() => {
    cy.loginAsAdmin();
    cy.intercept('GET', '/api/v1/settings/fresh/status', { status: 'ready' });
    cy.intercept('GET', '/api/v1/genres/movie', [{ id: 28, name: 'Action' }]);
    cy.intercept('GET', '/api/v1/genres/tv', []);
    cy.intercept('GET', '/api/v1/languages', [
      { iso_639_1: 'fr', english_name: 'French', name: 'Français' },
    ]).as('languages');
  });

  it('preserves a dirty draft across settings revalidation', () => {
    let serverSettings = { ...freshSettings };
    cy.intercept('GET', '/api/v1/settings/fresh', (request) => {
      request.reply(serverSettings);
    }).as('settings');
    cy.visit('/settings/discovery-sources/fresh');
    cy.wait('@settings');
    cy.get('#fresh-visibility').clear().type('12');
    cy.get('#minimumTmdbScore').clear().type('7');
    cy.then(() => {
      serverSettings = { ...serverSettings, freshVisibilityDays: 14 };
    });
    // SWR deduplicates focus revalidation for five seconds.
    cy.wait(5001);
    cy.window().then((window) =>
      window.dispatchEvent(new window.Event('focus'))
    );
    cy.wait('@settings')
      .its('response.body.freshVisibilityDays')
      .should('eq', 14);
    cy.get('#fresh-visibility').should('have.value', '12');
    cy.get('#minimumTmdbScore').should('have.value', '7');
  });

  it('shows a load failure and recovers on a page retry without saving', () => {
    let attempts = 0;
    let saves = 0;
    cy.intercept('GET', '/api/v1/settings/fresh', (request) => {
      request.reply(
        ++attempts === 1
          ? { statusCode: 503, body: { message: 'Fixture unavailable' } }
          : freshSettings
      );
    }).as('settings');
    cy.intercept('PUT', '/api/v1/settings/fresh', (request) => {
      saves++;
      request.reply({ statusCode: 500, body: { message: 'Unexpected save' } });
    });
    cy.visit('/settings/discovery-sources/fresh');
    cy.get('[role="alert"]').should(
      'contain.text',
      'Unable to load Fresh settings.'
    );
    cy.reload();
    cy.get('#fresh-visibility').should('have.value', '7');
    cy.then(() => expect(saves).to.eq(0));
  });

  it('keeps content-filter edits through connection refresh and a failed save retry', () => {
    cy.intercept('GET', '/api/v1/settings/fresh', freshSettings);
    cy.intercept('POST', '/api/v1/settings/fresh/test', { statusCode: 200 });
    cy.intercept('POST', '/api/v1/settings/fresh/filters', [
      { id: 7, name: 'Fresh Movies & TV', enabled: true },
    ]).as('filters');
    let saves = 0;
    cy.intercept('PUT', '/api/v1/settings/fresh', (request) => {
      expect(request.body.excludeGenreIds).to.deep.eq([28]);
      expect(request.body.excludeOriginalLanguages).to.deep.eq(['fr']);
      expect(request.body.minimumTmdbVotes).to.eq(25);
      request.reply(
        ++saves === 1
          ? { statusCode: 503, body: { message: 'Fixture unavailable' } }
          : freshSettings
      );
    }).as('save');
    cy.visit('/settings/discovery-sources/fresh');
    cy.wait('@languages');
    cy.get('#excludeGenreIds').type('Action{enter}');
    cy.get('#excludeOriginalLanguages').type('French{enter}');
    cy.get('#minimumTmdbVotes').clear().type('25');
    cy.contains('button', 'Test Connection & Load Filters').click();
    cy.wait('@filters');
    cy.get('#minimumTmdbVotes').should('have.value', '25');
    cy.contains('button', 'Save Changes').click();
    cy.wait('@save').its('response.statusCode').should('eq', 503);
    cy.get('[role="alert"]').should(
      'contain.text',
      'Unable to complete the action.'
    );
    cy.contains('button', 'Save Changes').click();
    cy.wait('@save').its('response.statusCode').should('eq', 200);
    cy.then(() => expect(saves).to.eq(2));
  });

  it('names current controls and avoids 390px horizontal overflow', () => {
    cy.viewport(390, 844);
    cy.intercept('GET', '/api/v1/settings/fresh', freshSettings);
    cy.visit('/settings/discovery-sources/fresh');
    for (const id of [
      'fresh-hostname',
      'fresh-port',
      'fresh-api-token',
      'fresh-filter',
      'fresh-visibility',
      'minimumTmdbScore',
      'minimumTmdbVotes',
    ]) {
      cy.get(`label[for="${id}"]`).invoke('text').should('not.be.empty');
      cy.get(`#${id}`).should('be.visible');
    }
    for (const label of ['Exclude Genres', 'Exclude Original Languages'])
      cy.get(`input[aria-label="${label}"]`).should('be.visible');
    for (const label of ['Enable Fresh', 'Use SSL'])
      cy.get(`[role="checkbox"][aria-label="${label}"]`).should('be.visible');
    cy.contains('button', 'Test Connection & Load Filters').should(
      'be.visible'
    );
    cy.contains('button', 'Save Changes').should('be.visible');
    cy.document().should((document) => {
      expect(document.documentElement.scrollWidth).to.be.at.most(
        document.documentElement.clientWidth
      );
    });
  });
});

describe('Fresh visibility browsing and session isolation', () => {
  it('switches visibility, media type and sort while preserving URL navigation', () => {
    cy.intercept('GET', '/api/v1/fresh?*', (request) => {
      const visibility = String(request.query.visibility || 'included');
      const mediaType = request.query.mediaType === 'tv' ? 'tv' : 'movie';
      const sort = String(request.query.sort || 'freshest');
      request.reply({
        page: 1,
        totalPages: 1,
        totalResults: 3,
        results: Array.from({ length: 3 }, (_, index) => ({
          id: 700 + index,
          mediaType,
          title: `${visibility} ${mediaType} ${sort} ${index}`,
          name: `${visibility} ${mediaType} ${sort} ${index}`,
          originalTitle: 'Synthetic',
          originalName: 'Synthetic',
          releaseDate: '2026-01-01',
          firstAirDate: '2026-01-01',
          adult: false,
          video: false,
          popularity: 1,
          voteCount: 123,
          voteAverage: 7,
          genreIds: [],
          overview: '',
          originalLanguage: 'en',
          posterPath: null,
          backdropPath: null,
          freshFirstSeenAt: '2026-01-01T00:00:00.000Z',
        })),
        status: {
          status: 'ready',
          refreshing: false,
          backfillComplete: true,
          itemCount: 3,
          pendingWork: 0,
        },
      });
    });
    cy.loginAsAdmin();
    cy.visit('/fresh');
    cy.contains('included movie freshest 0').should('exist');
    cy.get('select[aria-label="Visibility"]').select('excluded');
    cy.contains('excluded movie freshest 0').should('exist');
    cy.get('select[aria-label="Visibility"]').select('all');
    cy.contains('all movie freshest 0').should('exist');
    cy.get('select[aria-label="Visibility"]').select('excluded');
    cy.contains('excluded movie freshest 0').should('exist');
    cy.get('select[aria-label="Media type"]').select('tv');
    cy.contains('excluded tv freshest 0').should('exist');
    cy.get('select[aria-label="Sort Fresh media"]').select('oldest');
    cy.contains('excluded tv oldest 0').should('exist');
    cy.go('back');
    cy.get('select[aria-label="Visibility"]').should('have.value', 'excluded');
    cy.get('select[aria-label="Media type"]').should('have.value', 'all');
  });

  it('retains a populated excluded Shows grid and both loaded pages across focus changes', () => {
    let requests = 0;
    let identities = 0;
    cy.intercept('GET', '/api/v1/auth/me', (request) => {
      identities++;
      request.continue();
    });
    const poster = {
      statusCode: 200,
      headers: { 'content-type': 'image/svg+xml' },
      body: '<svg xmlns="http://www.w3.org/2000/svg" width="300" height="450"><rect width="300" height="450" fill="#334155"/><text x="30" y="220" fill="white">Synthetic poster</text></svg>',
    };
    cy.intercept('GET', 'https://image.tmdb.org/**', poster).as('poster');
    cy.intercept('GET', '/imageproxy/tmdb/**', poster).as('posterProxy');
    cy.intercept('GET', '/api/v1/fresh?*', (request) => {
      requests++;
      const page = Number(request.query.page || 1);
      request.reply({
        page,
        totalPages: 2,
        totalResults: 40,
        results: Array.from({ length: 20 }, (_, index) => ({
          id: page * 100 + index,
          mediaType: 'tv',
          name: `Fixture show ${page}-${index}`,
          originalName: `Fixture show ${page}-${index}`,
          firstAirDate: '2026-01-01',
          adult: false,
          popularity: 1,
          voteCount: 123,
          voteAverage: 7,
          genreIds: [],
          overview: '',
          originalLanguage: 'en',
          posterPath: `/synthetic-${page}-${index}.svg`,
          backdropPath: null,
          freshFirstSeenAt: '2026-01-01T00:00:00.000Z',
        })),
        status: {
          status: 'ready',
          refreshing: false,
          backfillComplete: true,
          itemCount: 40,
          pendingWork: 0,
        },
      });
    }).as('freshPage');
    cy.loginAsAdmin();
    cy.visit('/fresh?visibility=excluded&mediaType=tv&sort=oldest');
    cy.contains('Fixture show 1-0').should('exist');
    cy.get('img[src*="synthetic-"]')
      .first()
      .should('have.prop', 'naturalWidth')
      .and('be.greaterThan', 0);
    cy.scrollTo('bottom');
    cy.contains('Fixture show 2-0').should('exist');
    cy.then(() => {
      const before = requests;
      cy.window().trigger('blur');
      cy.window().trigger('focus');
      cy.get('select[aria-label="Visibility"]').should(
        'have.value',
        'excluded'
      );
      cy.get('select[aria-label="Media type"]').should('have.value', 'tv');
      cy.contains('Fixture show 1-0').should('exist');
      cy.contains('Fixture show 2-0').should('exist');
      cy.then(() => expect(requests).to.equal(before));
    });
    cy.then(() => {
      const before = requests;
      const beforeIdentity = identities;
      cy.wait(32000);
      cy.get('select[aria-label="Visibility"]').should(
        'have.value',
        'excluded'
      );
      cy.contains('Fixture show 1-0').should('exist');
      cy.contains('Fixture show 2-0').should('exist');
      cy.then(() => {
        expect(identities).to.be.greaterThan(beforeIdentity);
        expect(requests).to.equal(before);
      });
    });
    cy.screenshot('stage4c5-excluded-shows-pages');
    cy.intercept('GET', '/api/v1/tv/200*', {
      delay: 10000,
      body: {},
    });
    cy.get('a[href="/tv/200"]').first().click({ force: true });
    cy.location('pathname').should('eq', '/tv/200');
    cy.go('back');
    cy.get('select[aria-label="Visibility"]').should('have.value', 'excluded');
    cy.get('select[aria-label="Media type"]').should('have.value', 'tv');
    cy.get('select[aria-label="Sort Fresh media"]').should(
      'have.value',
      'oldest'
    );
    // The existing Web grid re-enters at its first page; verify the second
    // page remains reachable with the original selected browsing scope.
    cy.scrollTo('bottom');
    cy.contains('Fixture show 2-0').should('exist');
  });

  it('preserves all non-default views during normal periodic identity refresh', () => {
    let freshRequests = 0;
    cy.intercept('GET', '/api/v1/auth/me').as('periodicIdentity');
    cy.intercept('GET', '/api/v1/fresh?*', (request) => {
      freshRequests++;
      const visibility = String(request.query.visibility || 'included');
      request.reply({
        page: 1,
        totalPages: 1,
        totalResults: 1,
        results: [
          {
            id: 880,
            mediaType: 'movie',
            title: `Periodic ${visibility}`,
            originalTitle: 'Synthetic',
            releaseDate: '2026-01-01',
            adult: false,
            video: false,
            popularity: 1,
            voteCount: 123,
            voteAverage: 7,
            genreIds: [],
            overview: '',
            originalLanguage: 'en',
            posterPath: null,
            backdropPath: null,
            freshFirstSeenAt: '2026-01-01T00:00:00.000Z',
          },
        ],
        status: {
          status: 'ready',
          refreshing: false,
          backfillComplete: true,
          itemCount: 1,
          pendingWork: 0,
        },
      });
    });
    cy.loginAsAdmin();
    cy.visit('/fresh?visibility=excluded');
    cy.contains('Periodic excluded').should('exist');
    cy.wait('@periodicIdentity');
    for (const visibility of ['excluded', 'unknown', 'all']) {
      if (visibility !== 'excluded') {
        cy.get('select[aria-label="Visibility"]').select(visibility);
        cy.contains(`Periodic ${visibility}`).should('exist');
      }
      cy.then(() => {
        const before = freshRequests;
        cy.wait('@periodicIdentity', { requestTimeout: 40000 });
        cy.get('select[aria-label="Visibility"]').should(
          'have.value',
          visibility
        );
        cy.contains(`Periodic ${visibility}`).should('exist');
        cy.then(() => expect(freshRequests).to.equal(before));
      });
    }
  });

  it('keeps the latest selection when earlier visibility responses arrive late', () => {
    cy.intercept('GET', '/api/v1/fresh?*', (request) => {
      const visibility = String(request.query.visibility || 'included');
      const mediaType = request.query.mediaType === 'tv' ? 'tv' : 'movie';
      const sort = String(request.query.sort || 'freshest');
      const label = `${visibility} ${mediaType} ${sort}`;
      request.alias = `fresh_${visibility}_${mediaType}_${sort}`;
      request.reply({
        delay: visibility === 'excluded' || visibility === 'unknown' ? 3500 : 0,
        body: {
          page: 1,
          totalPages: 1,
          totalResults: 1,
          results: [
            {
              id: 990,
              mediaType,
              title: label,
              name: label,
              originalTitle: label,
              originalName: label,
              firstAirDate: '2026-01-01',
              releaseDate: '2026-01-01',
              adult: false,
              video: false,
              popularity: 1,
              voteCount: 123,
              voteAverage: 7,
              genreIds: [],
              overview: '',
              originalLanguage: 'en',
              posterPath: null,
              backdropPath: null,
              freshFirstSeenAt: '2026-01-01T00:00:00.000Z',
            },
          ],
          status: {
            status: 'ready',
            refreshing: false,
            backfillComplete: true,
            itemCount: 1,
            pendingWork: 0,
          },
        },
      });
    });
    cy.loginAsAdmin();
    cy.visit('/fresh');
    cy.contains('included movie freshest').should('exist');
    cy.get('select[aria-label="Visibility"]').select('excluded');
    cy.get('select[aria-label="Visibility"]').select('all');
    cy.contains('all movie freshest').should('exist');
    cy.wait('@fresh_excluded_movie_freshest');
    cy.get('select[aria-label="Visibility"]').should('have.value', 'all');
    cy.contains('all movie freshest').should('exist');
    cy.get('select[aria-label="Visibility"]').select('unknown');
    cy.window().trigger('blur');
    cy.window().trigger('focus');
    cy.get('select[aria-label="Visibility"]').select('included');
    cy.get('select[aria-label="Media type"]').select('tv');
    cy.get('select[aria-label="Sort Fresh media"]').select('oldest');
    cy.contains('included tv oldest').should('exist');
    cy.wait('@fresh_unknown_movie_freshest');
    cy.get('select[aria-label="Visibility"]').should('have.value', 'included');
    cy.contains('included tv oldest').should('exist');
    cy.contains('unknown movie freshest').should('not.exist');
  });

  it('keeps visibility on focus changes and refreshes user-specific results after a user switch', () => {
    let principal = 'admin';
    let requests = 0;
    // The global app-badge focus handler makes an unrelated request during logout.
    cy.intercept('GET', '/api/v1/request/count', { pending: 0 });
    cy.intercept('GET', '/api/v1/fresh?*', (request) => {
      requests++;
      const visibility = request.query.visibility || 'included';
      request.reply({
        page: 1,
        totalPages: 1,
        totalResults: 1,
        results: [
          {
            id: 101,
            mediaType: 'movie',
            title: `Fixture ${principal} ${visibility}`,
            originalTitle: `Fixture ${visibility}`,
            releaseDate: '2026-01-01',
            adult: false,
            video: false,
            popularity: 1,
            voteCount: 123,
            voteAverage: 7,
            genreIds: [],
            overview: '',
            originalLanguage: 'en',
            posterPath: null,
            backdropPath: null,
            freshFirstSeenAt: '2026-01-01T00:00:00.000Z',
          },
        ],
        status: {
          status: 'ready',
          refreshing: false,
          backfillComplete: true,
          itemCount: 1,
          pendingWork: 0,
        },
      });
    }).as('freshVisibility');
    cy.loginAsAdmin();
    cy.visit('/fresh?visibility=excluded');
    cy.contains('Fixture admin excluded').should('exist');
    cy.then(() => {
      const before = requests;
      cy.window().trigger('blur');
      cy.get('select[aria-label="Visibility"]').should(
        'have.value',
        'excluded'
      );
      cy.contains('Fixture admin excluded').should('exist');
      cy.window().trigger('focus');
      cy.get('select[aria-label="Visibility"]').should(
        'have.value',
        'excluded'
      );
      cy.contains('Fixture admin excluded').should('exist');
      cy.then(() => expect(requests).to.equal(before));
    });
    cy.request('POST', '/api/v1/auth/logout');
    cy.request('POST', '/api/v1/auth/local', {
      email: Cypress.expose('USER_EMAIL'),
      password: Cypress.expose('USER_PASSWORD'),
    });
    cy.then(() => {
      principal = 'user';
    });
    cy.request('/api/v1/auth/me').then(({ body }) => {
      cy.intercept('GET', '/api/v1/auth/me', {
        statusCode: 200,
        body,
        delay: 3000,
      }).as('freshIdentity');
    });
    // SWR throttles focus revalidation, including the preceding focus event.
    cy.wait(5100);
    cy.window().trigger('focus');
    cy.wait(500);
    cy.get('select[aria-label="Visibility"]').should('have.value', 'excluded');
    cy.wait('@freshIdentity');
    cy.get('select[aria-label="Visibility"]').should('have.value', 'excluded');
    cy.contains('Fixture user excluded').should('exist');
    cy.contains('Fixture admin excluded').should('not.exist');
    cy.request('/api/v1/fresh?visibility=excluded')
      .its('status')
      .should('eq', 200);
  });

  it('does not render a delayed previous-user response after the identity changes', () => {
    let principal = 'admin';
    let adminRequests = 0;
    cy.intercept('GET', '/api/v1/request/count', { pending: 0 });
    cy.intercept('GET', '/api/v1/fresh?*', (request) => {
      const owner = principal;
      if (owner === 'admin') adminRequests++;
      request.alias = owner === 'admin' ? 'oldFresh' : 'newFresh';
      request.reply({
        delay: owner === 'admin' ? 10000 : 0,
        body: {
          page: 1,
          totalPages: 1,
          totalResults: 1,
          results: [
            {
              id: 501,
              mediaType: 'movie',
              title: `Delayed ${owner}`,
              originalTitle: 'Delayed',
              releaseDate: '2026-01-01',
              adult: false,
              video: false,
              popularity: 1,
              voteCount: 123,
              voteAverage: 7,
              genreIds: [],
              overview: '',
              originalLanguage: 'en',
              posterPath: null,
              backdropPath: null,
              freshFirstSeenAt: '2026-01-01T00:00:00.000Z',
            },
          ],
          status: {
            status: 'ready',
            refreshing: false,
            backfillComplete: true,
            itemCount: 1,
            pendingWork: 0,
          },
        },
      });
    }).as('delayedFresh');
    cy.loginAsAdmin();
    cy.request('/api/v1/auth/me').its('body.id').as('oldUserId');
    cy.visit('/fresh?visibility=excluded');
    cy.get('select[aria-label="Visibility"]')
      .should('have.value', 'excluded')
      .should(() => expect(adminRequests).to.equal(1));
    // Replace the session principal without an intervening unauthenticated
    // redirect; logout itself is exercised by the preceding test.
    cy.request('POST', '/api/v1/auth/local', {
      email: Cypress.expose('USER_EMAIL'),
      password: Cypress.expose('USER_PASSWORD'),
    });
    cy.then(() => {
      principal = 'user';
    });
    cy.request('/api/v1/auth/me').then(({ body }) => {
      cy.get('@oldUserId').then((oldUserId) => {
        expect(body.id).not.to.equal(oldUserId);
      });
      cy.intercept('GET', '/api/v1/auth/me', {
        statusCode: 200,
        body,
      }).as('switchedIdentity');
    });
    // Allow SWR's normal focus throttle to elapse before requesting identity refresh.
    cy.wait(5100);
    cy.window().trigger('focus');
    cy.wait('@switchedIdentity');
    cy.wait('@newFresh');
    cy.contains('Delayed user').should('exist');
    cy.wait('@oldFresh');
    cy.contains('Delayed user').should('exist');
    cy.contains('Delayed admin').should('not.exist');
  });
});
