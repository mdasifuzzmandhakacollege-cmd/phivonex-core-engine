import { Router, Response } from 'express';
import { requireAuth, AuthRequest } from '../middleware/authMiddleware';
import { getDynamicAffiliateTreeOverview } from '../services/dynamicAffiliateTreeService';

export const dynamicAffiliateTreeRouter = Router();

/**
 * GET /api/network/dynamic-tree-overview
 * Authenticated read-only endpoint returning dynamic binary/unilevel tree overview,
 * canonical qualifying volume roll-ups, non-qualifying Trading Pool telemetry, and search matches.
 */
dynamicAffiliateTreeRouter.get(
  '/dynamic-tree-overview',
  requireAuth,
  async (req: AuthRequest, res: Response): Promise<void> => {
    try {
      res.setHeader('Cache-Control', 'no-store, private');
      const userId = req.user!.id;
      const mode = typeof req.query.mode === 'string' ? req.query.mode : undefined;
      const rootUserId =
        typeof req.query.rootUserId === 'string' && req.query.rootUserId.trim()
          ? req.query.rootUserId.trim()
          : undefined;
      const maxDepth =
        typeof req.query.maxDepth === 'string' ? req.query.maxDepth : undefined;
      const search =
        typeof req.query.search === 'string' ? req.query.search : undefined;

      const overview = await getDynamicAffiliateTreeOverview(userId, {
        mode,
        rootUserId,
        maxDepth,
        search,
      });

      res.status(200).json({
        success: true,
        data: overview,
      });
    } catch (err: any) {
      console.error('[DynamicAffiliateTreeRoutes] Error in GET /dynamic-tree-overview:', err);
      res.status(err.statusCode || 500).json({
        error: err.code || 'INTERNAL_SERVER_ERROR',
        message: err.message || 'Failed to retrieve dynamic affiliate tree overview.',
      });
    }
  }
);
