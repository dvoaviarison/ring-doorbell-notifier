import { Router } from 'express';

async function getCameraNames(ringApi) {
  const locations = await ringApi.getLocations();
  return locations.flatMap(location =>
    Array.isArray(location.cameras) ? location.cameras.map(camera => camera.name) : []
  );
}

export function createCameraRouter({ getRingApi, refreshRingAccount, logger }) {
  const router = Router();

  router.get('/', async (req, res) => {
    try {
      const ringApi = getRingApi(req.ringOwner);
      if (!ringApi) {
        return res.status(503).json({ error: 'Ring is not authenticated. Sign in to Ring first.' });
      }
      return res.json(await getCameraNames(ringApi));
    } catch (error) {
      logger.error('Error fetching cameras:', error);
      return res.status(500).json({ error: 'Could not load Ring cameras.' });
    }
  });

  router.post('/refresh', async (req, res) => {
    if (!req.accountEmail || req.accountEmail !== req.ringOwner) {
      return res.status(403).json({ error: 'Only Ring account owners can refresh camera notifications.' });
    }

    try {
      if (!getRingApi(req.ringOwner)) {
        return res.status(503).json({ error: 'Ring is not authenticated. Sign in to Ring first.' });
      }
      await refreshRingAccount(req.ringOwner);
      const ringApi = getRingApi(req.ringOwner);
      if (!ringApi) {
        return res.status(503).json({ error: 'Ring is not authenticated. Sign in to Ring first.' });
      }
      return res.json(await getCameraNames(ringApi));
    } catch (error) {
      logger.error('Error refreshing Ring camera notifications:', error);
      return res.status(error?.status === 503 ? 503 : 500).json({
        error: 'Could not refresh Ring camera notifications.'
      });
    }
  });

  return router;
}
