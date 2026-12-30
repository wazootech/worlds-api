/**
 * timeTravel rewinds a D1 database with Cloudflare's Time Travel, using an API
 * token for the trial account. The restore overwrites the whole database.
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
      if (!res.ok) {
        throw new Error(`Time Travel: Cloudflare answered ${res.status}`);
      }
      return (await res.json()) as { result?: { bookmark?: string } };
    };
    const bookmark = (await call("/bookmark", "GET")).result?.bookmark;
    if (!bookmark) throw new Error("Time Travel: Cloudflare gave no bookmark");
    await change();
    await call(`/restore?bookmark=${encodeURIComponent(bookmark)}`, "POST");
  };
}
