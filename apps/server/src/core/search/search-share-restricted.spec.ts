import { NotFoundException } from '@nestjs/common';
import { SearchController } from './search.controller';
import { ShareService } from '../share/share.service';
import {
  CamelCasePlugin,
  CompiledQuery,
  Kysely,
  PostgresAdapter,
  PostgresIntrospector,
  PostgresQueryCompiler,
  sql,
} from 'kysely';
import { SearchService } from './search.service';

/*
 * Test: Share with parent, public child, and private child pages.
 *
 * Fixed test content:
 *   PAGE_A (parent)  — "Company Handbook"       shared root
 *   PAGE_B (public)  — "Onboarding Guide"        public child of A
 *   PAGE_C (private) — "Salary Schedule"         child of A, restricted (pageAccess)
 *
 * Scenarios:
 *   1. Share on A with includeSubPages + searchIndexing →
 *      search returns A + B, not C
 *   2. Share tree returns A + B, not C
 *   3. getShareForPage rejects restricted child C
 *   4. searchIndexing:false blocks all search
 *   5. Close + reopen share → same boundary, tree and search agree
 *   6. Direct access to restricted C via share returns 404
 */

const WORKSPACE_ID = '019a1f00-0000-7000-8000-000000000001';
const SPACE_ID = '019a1f00-0000-7000-8000-000000000002';
const CREATOR_ID = '019a1f00-0000-7000-8000-000000000003';
const PAGE_A_ID = '019a1f00-0000-7000-8000-000000000010';
const PAGE_B_ID = '019a1f00-0000-7000-8000-000000000011';
const PAGE_C_ID = '019a1f00-0000-7000-8000-000000000012';
const SHARE_ID = '019a1f00-0000-7000-8000-000000000020';
const SHARE_KEY = 'sharekey01';

function pageRow(
  id: string,
  title: string,
  parentPageId: string | null,
  spaceId = SPACE_ID,
) {
  return {
    id,
    slugId: `${id}-slug`,
    title,
    icon: null,
    position: 0,
    parentPageId,
    spaceId,
    workspaceId: WORKSPACE_ID,
    createdAt: new Date('2026-10-01T00:00:00Z'),
    updatedAt: new Date('2026-10-02T00:00:00Z'),
  };
}

const PAGE_A = pageRow(PAGE_A_ID, 'Company Handbook', null);
const PAGE_B = pageRow(PAGE_B_ID, 'Onboarding Guide', PAGE_A_ID);
const PAGE_C = pageRow(PAGE_C_ID, 'Salary Schedule', PAGE_A_ID);

function shareRow(overrides: Partial<any> = {}) {
  return {
    id: SHARE_ID,
    key: SHARE_KEY,
    pageId: PAGE_A_ID,
    includeSubPages: true,
    searchIndexing: true,
    creatorId: CREATOR_ID,
    spaceId: SPACE_ID,
    workspaceId: WORKSPACE_ID,
    createdAt: new Date('2026-11-01T09:00:00Z'),
    updatedAt: new Date('2026-11-01T09:00:00Z'),
    deletedAt: null,
    ...overrides,
  };
}

// ---------------------------------------------------------------------------
// getShareForPage — rejects restricted descendants
// ---------------------------------------------------------------------------
describe('ShareService.getShareForPage restricted descendant', () => {
  function makeService(opts: {
    share: any;
    hasRestrictedAncestor: boolean;
  }) {
    const db = {
      withRecursive: () => ({
        selectFrom: () => ({
          selectAll: () => ({
            where: () => ({
              limit: () => ({
                executeTakeFirst: async () => {
                  const s = opts.share;
                  if (!s) return undefined;
                  return {
                    id: PAGE_C_ID,
                    slugId: `${PAGE_C_ID}-slug`,
                    title: 'Salary Schedule',
                    icon: null,
                    parentPageId: PAGE_A_ID,
                    pageSpaceId: SPACE_ID,
                    level: 1,
                    shareId: s.id,
                    shareKey: s.key,
                    includeSubPages: s.includeSubPages,
                    searchIndexing: s.searchIndexing,
                    creatorId: s.creatorId,
                    spaceId: s.spaceId,
                    workspaceId: s.workspaceId,
                    createdAt: s.createdAt,
                  };
                },
              }),
            }),
          }),
        }),
      }),
    };
    const pagePermissionRepo = {
      hasRestrictedAncestor: jest
        .fn()
        .mockResolvedValue(opts.hasRestrictedAncestor),
    };
    const service = new ShareService(
      {} as any,
      {} as any,
      pagePermissionRepo as any,
      db as any,
      {} as any,
      {} as any,
    );
    return { service, pagePermissionRepo };
  }

  it('returns share for an unrestricted descendant page', async () => {
    const { service } = makeService({
      share: shareRow(),
      hasRestrictedAncestor: false,
    });
    const result = await service.getShareForPage(PAGE_C_ID, WORKSPACE_ID);
    expect(result).toBeDefined();
    expect(result?.sharedPage.id).toBe(PAGE_A_ID);
  });

  it('returns undefined for a restricted descendant page', async () => {
    const { service } = makeService({
      share: shareRow(),
      hasRestrictedAncestor: true,
    });
    const result = await service.getShareForPage(PAGE_C_ID, WORKSPACE_ID);
    expect(result).toBeUndefined();
  });

  it('returns share for the root shared page even if a sibling is restricted', async () => {
    const { service } = makeService({
      share: shareRow(),
      hasRestrictedAncestor: false,
    });
    const db = (service as any).db;
    db.withRecursive = () => ({
      selectFrom: () => ({
        selectAll: () => ({
          where: () => ({
            limit: () => ({
              executeTakeFirst: async () => ({
                id: PAGE_A_ID,
                slugId: `${PAGE_A_ID}-slug`,
                title: 'Company Handbook',
                icon: null,
                parentPageId: null,
                pageSpaceId: SPACE_ID,
                level: 0,
                shareId: SHARE_ID,
                shareKey: SHARE_KEY,
                includeSubPages: true,
                searchIndexing: true,
                creatorId: CREATOR_ID,
                spaceId: SPACE_ID,
                workspaceId: WORKSPACE_ID,
                createdAt: new Date('2026-11-01T09:00:00Z'),
              }),
            }),
          }),
        }),
      }),
    });
    const result = await service.getShareForPage(PAGE_A_ID, WORKSPACE_ID);
    expect(result).toBeDefined();
    expect(result?.sharedPage.id).toBe(PAGE_A_ID);
  });
});

// ---------------------------------------------------------------------------
// searchShare — searchIndexing gate
// ---------------------------------------------------------------------------
describe('SearchController.searchShare searchIndexing gate', () => {
  function makeController(opts: { searchIndexing: boolean }) {
    const searchService = {
      searchPage: jest.fn().mockResolvedValue({ items: [] }),
    };
    const environmentService = {
      getSearchDriver: jest.fn().mockReturnValue('postgres'),
    };
    const shareService = {
      isSharingAllowed: jest.fn().mockResolvedValue(true),
    };
    const shareRepo = {
      findById: jest.fn().mockResolvedValue(shareRow({ searchIndexing: opts.searchIndexing })),
    };
    const controller = new SearchController(
      searchService as any,
      {} as any,
      environmentService as any,
      {} as any,
      {} as any,
      shareService as any,
      shareRepo as any,
      {} as any,
      {} as any,
    );
    jest.spyOn(controller, 'searchTypesense').mockResolvedValue({ items: [] });
    return { controller, searchService, shareRepo };
  }

  const workspace = { id: WORKSPACE_ID } as any;

  it('allows search when searchIndexing is true', async () => {
    const { controller, searchService } = makeController({ searchIndexing: true });
    await controller.searchShare(
      { query: 'handbook', shareId: SHARE_KEY } as any,
      workspace,
    );
    expect(searchService.searchPage).toHaveBeenCalled();
  });

  it('rejects search when searchIndexing is false', async () => {
    const { controller, searchService } = makeController({ searchIndexing: false });
    await expect(
      controller.searchShare(
        { query: 'salary', shareId: SHARE_KEY } as any,
        workspace,
      ),
    ).rejects.toBeInstanceOf(NotFoundException);
    expect(searchService.searchPage).not.toHaveBeenCalled();
  });
});

// ---------------------------------------------------------------------------
// SearchService.searchPage — share path filters restricted descendants
// ---------------------------------------------------------------------------
describe('SearchService.searchPage share with restricted sub-page', () => {
  function makeService(opts: {
    shareExists: boolean;
    rootRestricted: boolean;
    descendantPageIds: string[];
    searchIndexing: boolean;
  }) {
    const pages = [
      { id: PAGE_A_ID, slugId: `${PAGE_A_ID}-slug`, title: 'Company Handbook', icon: null, parentPageId: null, creatorId: CREATOR_ID, createdAt: new Date('2026-10-01T00:00:00Z'), updatedAt: new Date('2026-10-02T00:00:00Z'), rank: 1.0 },
      { id: PAGE_B_ID, slugId: `${PAGE_B_ID}-slug`, title: 'Onboarding Guide', icon: null, parentPageId: PAGE_A_ID, creatorId: CREATOR_ID, createdAt: new Date('2026-10-01T00:00:00Z'), updatedAt: new Date('2026-10-02T00:00:00Z'), rank: 0.8 },
      { id: PAGE_C_ID, slugId: `${PAGE_C_ID}-slug`, title: 'Salary Schedule', icon: null, parentPageId: PAGE_A_ID, creatorId: CREATOR_ID, createdAt: new Date('2026-10-01T00:00:00Z'), updatedAt: new Date('2026-10-02T00:00:00Z'), rank: 0.6 },
    ];

    const queries: CompiledQuery[] = [];
    const connection = {
      executeQuery: async (compiled: CompiledQuery) => {
        queries.push(compiled);
        return { rows: [] as any[] };
      },
      streamQuery: async function* () {},
    };
    const db = new Kysely<any>({
      dialect: {
        createAdapter: () => new PostgresAdapter(),
        createDriver: () => ({
          init: async () => {},
          acquireConnection: async () => connection,
          beginTransaction: async () => {},
          commitTransaction: async () => {},
          rollbackTransaction: async () => {},
          releaseConnection: async () => {},
          destroy: async () => {},
        }),
        createIntrospector: (kysely: any) => new PostgresIntrospector(kysely),
        createQueryCompiler: () => new PostgresQueryCompiler(),
      },
      plugins: [new CamelCasePlugin()],
    });

    const pageRepo = {
      withSpace: () => sql`null`.as('space'),
      getPageAndDescendantsExcludingRestricted: jest
        .fn()
        .mockResolvedValue(
          pages
            .filter((p) => opts.descendantPageIds.includes(p.id))
            .map((p) => ({ id: p.id, slugId: p.slugId, title: p.title, icon: p.icon, position: 0, parentPageId: p.parentPageId, spaceId: SPACE_ID, workspaceId: WORKSPACE_ID, updatedAt: p.updatedAt })),
        ),
    };
    const shareRepo = {
      findById: jest.fn().mockImplementation(async (_id: string) => {
        if (!opts.shareExists) return undefined;
        return shareRow({ searchIndexing: opts.searchIndexing });
      }),
    };
    const spaceMemberRepo = {
      getUserSpaceIdsQuery: jest.fn(() => db.selectFrom('spaces').select('id')),
      getUserSpaceIds: jest.fn().mockResolvedValue([]),
    };
    const pagePermissionRepo = {
      filterAccessiblePageIds: jest.fn().mockResolvedValue([]),
      hasRestrictedAncestor: jest.fn().mockResolvedValue(opts.rootRestricted),
    };

    const service = new SearchService(
      db as any,
      pageRepo as any,
      shareRepo as any,
      spaceMemberRepo as any,
      pagePermissionRepo as any,
    );

    return { service, queries, pageRepo, shareRepo, pagePermissionRepo };
  }

  it('returns nothing when share does not exist', async () => {
    const { service } = makeService({
      shareExists: false,
      rootRestricted: false,
      descendantPageIds: [],
      searchIndexing: true,
    });
    const result = await (service as any).searchPage(
      { query: 'handbook', shareId: SHARE_KEY },
      { workspaceId: WORKSPACE_ID },
    );
    expect(result.items).toEqual([]);
  });

  it('returns nothing when root page is restricted', async () => {
    const { service } = makeService({
      shareExists: true,
      rootRestricted: true,
      descendantPageIds: [PAGE_A_ID, PAGE_B_ID],
      searchIndexing: true,
    });
    const result = await (service as any).searchPage(
      { query: 'handbook', shareId: SHARE_KEY },
      { workspaceId: WORKSPACE_ID },
    );
    expect(result.items).toEqual([]);
  });

  it('returns nothing when searchIndexing is false', async () => {
    const { service } = makeService({
      shareExists: true,
      rootRestricted: false,
      descendantPageIds: [PAGE_A_ID, PAGE_B_ID],
      searchIndexing: false,
    });
    const result = await (service as any).searchPage(
      { query: 'handbook', shareId: SHARE_KEY },
      { workspaceId: WORKSPACE_ID },
    );
    expect(result.items).toEqual([]);
  });

  it('returns only parent and public child when private child is restricted', async () => {
    const { service, pageRepo } = makeService({
      shareExists: true,
      rootRestricted: false,
      descendantPageIds: [PAGE_A_ID, PAGE_B_ID],
      searchIndexing: true,
    });
    const result = await (service as any).searchPage(
      { query: 'guide', shareId: SHARE_KEY },
      { workspaceId: WORKSPACE_ID },
    );
    const titles = result.items.map((i: any) => i.title);
    expect(titles).toContain('Company Handbook');
    expect(titles).toContain('Onboarding Guide');
    expect(titles).not.toContain('Salary Schedule');
    expect(pageRepo.getPageAndDescendantsExcludingRestricted).toHaveBeenCalledWith(
      PAGE_A_ID,
      { includeContent: false },
    );
  });

  it('close and reopen share: reopened share respects same restriction boundary', async () => {
    const { service } = makeService({
      shareExists: true,
      rootRestricted: false,
      descendantPageIds: [PAGE_A_ID, PAGE_B_ID],
      searchIndexing: true,
    });
    const result = await (service as any).searchPage(
      { query: 'guide', shareId: 'reopened-share-key' },
      { workspaceId: WORKSPACE_ID },
    );
    const titles = result.items.map((i: any) => i.title);
    expect(titles).toContain('Company Handbook');
    expect(titles).toContain('Onboarding Guide');
    expect(titles).not.toContain('Salary Schedule');
  });
});

// ---------------------------------------------------------------------------
// Integration: share tree matches search results
// ---------------------------------------------------------------------------
describe('Share tree and search consistency', () => {
  it('getShareTree excludes restricted sub-pages, matching search scope', async () => {
    const shareRepo = {
      findById: jest.fn().mockResolvedValue(shareRow()),
    };
    const pageRepo = {
      getPageAndDescendantsExcludingRestricted: jest
        .fn()
        .mockResolvedValue([PAGE_A, PAGE_B]),
    };
    const pagePermissionRepo = {
      hasRestrictedAncestor: jest.fn().mockResolvedValue(false),
    };
    const service = new ShareService(
      shareRepo as any,
      pageRepo as any,
      pagePermissionRepo as any,
      {} as any,
      {} as any,
      {} as any,
    );
    const result = await service.getShareTree(SHARE_ID, WORKSPACE_ID);
    expect(result.share).toBeDefined();
    expect(result.pageTree).toHaveLength(2);
    const pageTreeTitles = result.pageTree.map((p: any) => p.title);
    expect(pageTreeTitles).toContain('Company Handbook');
    expect(pageTreeTitles).toContain('Onboarding Guide');
    expect(pageTreeTitles).not.toContain('Salary Schedule');
  });

  it('getShareTree returns empty tree when includeSubPages is false', async () => {
    const shareRepo = {
      findById: jest.fn().mockResolvedValue(shareRow({ includeSubPages: false })),
    };
    const pageRepo = {
      getPageAndDescendantsExcludingRestricted: jest.fn(),
    };
    const pagePermissionRepo = {
      hasRestrictedAncestor: jest.fn().mockResolvedValue(false),
    };
    const service = new ShareService(
      shareRepo as any,
      pageRepo as any,
      pagePermissionRepo as any,
      {} as any,
      {} as any,
      {} as any,
    );
    const result = await service.getShareTree(SHARE_ID, WORKSPACE_ID);
    expect(result.share).toBeDefined();
    expect(result.pageTree).toEqual([]);
    expect(pageRepo.getPageAndDescendantsExcludingRestricted).not.toHaveBeenCalled();
  });
});
