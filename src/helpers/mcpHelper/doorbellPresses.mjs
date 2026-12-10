const latestPressByAccount = new Map();
const subscribersByAccount = new Map();

function normalizeEmail(email) {
  if (typeof email !== 'string' || !email.trim()) {
    throw new TypeError('A Google account email is required for MCP doorbell events.');
  }
  return email.trim().toLowerCase();
}

export function getLatestDoorbellPress(email) {
  return latestPressByAccount.get(normalizeEmail(email)) ?? null;
}

export function subscribeToDoorbellPresses(email, notify) {
  const accountEmail = normalizeEmail(email);
  if (typeof notify !== 'function') throw new TypeError('An MCP resource notification callback is required.');

  const subscribers = subscribersByAccount.get(accountEmail) ?? new Set();
  subscribers.add(notify);
  subscribersByAccount.set(accountEmail, subscribers);

  return () => {
    subscribers.delete(notify);
    if (!subscribers.size) subscribersByAccount.delete(accountEmail);
  };
}

export async function publishDoorbellPress(event, email) {
  const accountEmail = normalizeEmail(email);
  if (!event || typeof event.description !== 'string' || typeof event.cameraName !== 'string' ||
      !(event.timestamp instanceof Date) || Number.isNaN(event.timestamp.getTime())) {
    throw new TypeError('A valid Ring doorbell press event is required.');
  }

  const press = {
    description: event.description,
    timestamp: event.timestamp.toISOString(),
    cameraName: event.cameraName,
    ...(typeof event.eventId === 'string' ? { eventId: event.eventId } : {})
  };
  latestPressByAccount.set(accountEmail, press);

  const subscribers = [...(subscribersByAccount.get(accountEmail) ?? [])];
  await Promise.all(subscribers.map(notify => notify()));
}
