/** How long a restored database takes to answer with its earlier contents. */
const SETTLE_MS = 10_000;

/**
 * timeTravel rewinds a D1 database with Cloudflare's Time Travel, using an API
 * token for the trial account.
 */
export function timeTravel(accountId: string, token: string) {
  return async (databaseId: string, change: () => Promise<void>) => {
    const base = `https://api.cloudflare.com/client/v4/accounts/${accountId}/d1/database/${databaseId}/time_travel`;
    const call = async (path: string, method: string) => {
      const res = await fetch(base + path, {
        method,
        headers: { authorization: `Bearer ${token}` },
      });
      // The address holds the account ID, so only the status is shown.
      if (!res.ok) throw new Error(`Cloudflare answered ${res.status}`);
      return (await res.json()) as { result: { bookmark: string } };
    };
    const { bookmark } = (await call("/bookmark", "GET")).result;
    await change();
    await call(`/restore?bookmark=${encodeURIComponent(bookmark)}`, "POST");
    await new Promise((done) => setTimeout(done, SETTLE_MS));
  };
}
