import dataSource from '@server/datasource';
import backgroundDatabaseWriteCoordinator from '@server/lib/backgroundDatabaseWriteCoordinator';
import { freshContentFilterSchema } from '@server/lib/fresh/contentFilters';
import {
  clearFreshFilterIncomplete,
  freshFilterNeedsRecovery,
  markFreshFilterIncomplete,
  runFreshFilterTransition,
} from '@server/lib/fresh/filterTransition';
import { freshSourceKey } from '@server/lib/fresh/normalize';
import { freshContentFilterFingerprint } from '@server/lib/fresh/queryFacts';
import {
  reclassifyFreshQueryFacts,
  summarizeFreshQueryFacts,
} from '@server/lib/fresh/queryFactsRefresh';
import freshService, {
  normalizeFreshSettings,
  publicFreshSettings,
} from '@server/lib/fresh/service';
import { getSettings, type FreshSettings } from '@server/lib/settings';
import logger from '@server/logger';
import { Router } from 'express';
import type { DataSource } from 'typeorm';
import { z } from 'zod';

const updateSchema = z
  .object({
    enabled: z.boolean(),
    baseUrl: z.string().max(2048),
    apiToken: z.string().max(4096).optional(),
    filterId: z.number().int().nonnegative(),
    cachedFilterName: z.string().max(200),
    freshVisibilityDays: z.number().int().min(1).max(365),
    ...freshContentFilterSchema,
  })
  .strict();
const connectionSchema = z
  .object({
    baseUrl: z.string().max(2048).optional(),
    apiToken: z.string().max(4096).optional(),
  })
  .strict();

export const mergeFreshSettingsUpdate = (
  current: FreshSettings,
  body: unknown
): FreshSettings => {
  const update = updateSchema.parse(body);
  return normalizeFreshSettings({
    ...current,
    ...update,
    apiToken: update.apiToken?.trim() ? update.apiToken : current.apiToken,
  });
};
const connection = (body: unknown): FreshSettings => {
  const current = getSettings().fresh;
  const value = connectionSchema.parse(body);
  return {
    ...current,
    baseUrl: value.baseUrl?.trim() || current.baseUrl,
    apiToken: value.apiToken?.trim() || current.apiToken,
  };
};

export const createFreshSettingsRoutes = (
  database: DataSource = dataSource
) => {
  const freshSettingsRoutes = Router();
  freshSettingsRoutes.get('/', (_req, res) =>
    res.json(publicFreshSettings(getSettings().fresh))
  );
  freshSettingsRoutes.put('/', async (req, res, next) => {
    let savedSettings = false;
    try {
      const saved = await runFreshFilterTransition(async (guardReads) => {
        const settings = getSettings();
        const previous = { ...settings.fresh };
        const updated = mergeFreshSettingsUpdate(previous, req.body);
        const changed =
          previous.reclassificationPending === true ||
          freshFilterNeedsRecovery() ||
          freshContentFilterFingerprint(previous) !==
            freshContentFilterFingerprint(updated);
        if (
          changed ||
          previous.enabled !== updated.enabled ||
          previous.freshVisibilityDays !== updated.freshVisibilityDays ||
          freshSourceKey(previous) !== freshSourceKey(updated)
        )
          guardReads();
        freshService.configure(updated);
        settings.fresh = { ...updated, reclassificationPending: changed };
        try {
          await settings.save();
          savedSettings = true;
        } catch (error) {
          settings.fresh = previous;
          freshService.configure(previous);
          throw error;
        }
        if (changed) {
          const transitionIdentity = `${freshSourceKey(updated)}:${freshContentFilterFingerprint(updated)}`;
          markFreshFilterIncomplete(transitionIdentity);
          const started = Date.now();
          let recalculated = 0;
          let summary:
            | Awaited<ReturnType<typeof summarizeFreshQueryFacts>>
            | undefined;
          try {
            let cancelledWhileQueued = false;
            let startedWork = false;
            let timer: ReturnType<typeof setTimeout> | undefined;
            const work = backgroundDatabaseWriteCoordinator.runExclusive(
              async () => {
                if (cancelledWhileQueued) return;
                startedWork = true;
                if (timer) clearTimeout(timer);
                const now = new Date();
                for (;;) {
                  const batch = await reclassifyFreshQueryFacts({
                    database,
                    settings: updated,
                    now,
                    canContinue: () => Date.now() - started <= 30000,
                  });
                  recalculated += batch.recalculated;
                  if (!batch.examined) break;
                  if (!batch.recalculated)
                    throw new Error('Fresh reclassification made no progress');
                  if (Date.now() - started > 30000)
                    throw new Error(
                      'Fresh reclassification exceeded its budget'
                    );
                }
                summary = await summarizeFreshQueryFacts(
                  database,
                  updated,
                  now
                );
                if (summary.stale !== 0)
                  throw new Error('Fresh reclassification is incomplete');
              }
            );
            const queueDeadline = new Promise<never>((_resolve, reject) => {
              timer = setTimeout(() => {
                if (!startedWork) {
                  cancelledWhileQueued = true;
                  reject(new Error('Fresh reclassification queue timed out'));
                }
              }, 30000);
            });
            try {
              await Promise.race([work, queueDeadline]);
            } finally {
              if (timer) clearTimeout(timer);
            }
            settings.fresh = { ...updated, reclassificationPending: false };
            try {
              await settings.save();
            } catch (error) {
              settings.fresh = { ...updated, reclassificationPending: true };
              throw error;
            }
            clearFreshFilterIncomplete(transitionIdentity);
            logger.info('Fresh administrative reclassification completed', {
              label: 'Fresh',
              trigger: 'settings',
              recalculated,
              ...summary,
              durationMs: Date.now() - started,
            });
          } catch (error) {
            logger.warn('Fresh administrative reclassification failed', {
              label: 'Fresh',
              recalculated,
              durationMs: Date.now() - started,
            });
            throw error;
          }
        }
        return publicFreshSettings(updated);
      });
      return res.json(saved);
    } catch {
      if (savedSettings)
        return next({
          status: 503,
          message:
            'Fresh settings were saved, but reclassification is incomplete.',
        });
      return next({ status: 400, message: 'Unable to save Fresh settings.' });
    }
  });
  freshSettingsRoutes.post('/test', async (req, res, next) => {
    try {
      await freshService.test(connection(req.body));
      return res.json({ success: true });
    } catch {
      return next({ status: 502, message: 'Unable to connect to autobrr.' });
    }
  });
  freshSettingsRoutes.post('/filters', async (req, res, next) => {
    try {
      return res.json(await freshService.filters(connection(req.body)));
    } catch {
      return next({
        status: 502,
        message: 'Unable to retrieve autobrr filters.',
      });
    }
  });
  freshSettingsRoutes.get('/status', async (_req, res, next) => {
    try {
      return res.json(await freshService.status());
    } catch {
      return next({
        status: 503,
        message: 'Fresh status temporarily unavailable.',
      });
    }
  });
  return freshSettingsRoutes;
};
export default createFreshSettingsRoutes();
