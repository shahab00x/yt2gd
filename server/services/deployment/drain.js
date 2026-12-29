export function createDrain(initiallyPaused = false) {
  let paused = initiallyPaused;
  let count = 0;
  let onIdle;

  function enter() {
    if (paused) return null;
    count++;
    return () => {
      if (--count === 0) onIdle?.();
    };
  }

  return {
    enter,
    get paused() { return paused; },
    resume() { paused = false; },
    async pause(timeout) {
      paused = true;
      if (!count) return true;
      return new Promise(resolve => {
        const finish = result => {
          clearTimeout(timer);
          onIdle = null;
          resolve(result);
        };
        const timer = setTimeout(() => finish(false), timeout);
        onIdle = () => finish(true);
      });
    },
  };
}

export const work = createDrain(process.env.YT2GD_MANAGED === '1');

export function busyResponse(res) {
  return res.status(503).json({ error: 'Application writes are paused during deployment.', code: 'DEPLOYMENT_PAUSED' });
}

// Keep tracking asynchronous filesystem and remote operations if the HTTP client disconnects.
export function trackWork(handler) {
  return async (req, res, next) => {
    const leave = work.enter();
    if (!leave) return busyResponse(res);
    try {
      await handler(req, res, next);
    } catch (err) {
      next(err);
    } finally {
      leave();
    }
  };
}
