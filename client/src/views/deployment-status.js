export const operationKey = 'yt2gd-app-operation';
const finished = new Set(['succeeded', 'failed', 'restored']);

export async function watchDeployment({
  getStatus, onPending, onResult, onLogin, onTimeout, stopped, accept = () => true,
  now = Date.now, wait = ms => new Promise(resolve => setTimeout(resolve, ms)), timeout = 10 * 60_000,
}) {
  const deadline = now() + timeout;
  while (!stopped() && now() < deadline) {
    let status;
    try {
      status = await getStatus(AbortSignal.timeout(Math.min(8_000, Math.max(1, deadline - now()))));
    } catch (err) {
      if (stopped()) return;
      if (err.status === 401) {
        onLogin();
        return;
      }
    }
    if (stopped()) return;
    if (status && accept(status.operation)) {
      const operation = status.operation;
      if (!operation || finished.has(operation.state)) {
        onResult(status);
        return;
      }
      onPending(operation);
    }
    if (now() < deadline) await wait(2000);
  }
  if (!stopped()) onTimeout();
}
