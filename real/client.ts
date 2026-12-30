import { expect } from "vitest";

/** Send makes one request to a server. */
export type Send = (path: string, init: RequestInit) => Promise<Response>;

/** Answer holds the fields these tests read from either API. */
export type Answer = {
  connection: {
    state: string;
    searchByMeaning?: boolean;
    resources: { databaseId: string };
  };
  world: { id: string; storageLocation?: string };
  token: { token: string };
  results: { bindings: { n: { value: string } }[] };
  mode?: string;
};

/** client returns a caller that signs requests and checks their status. */
export function client(send: Send, token: string) {
  return async <T = Answer>(
    method: string,
    path: string,
    body?: unknown,
    status = 200,
  ): Promise<T> => {
    const res = await send(path, {
      method,
      headers: {
        authorization: `Bearer ${token}`,
        "content-type": "application/json",
      },
      ...(body !== undefined && { body: JSON.stringify(body) }),
    });
    expect(res.status, `${method} ${path}`).toBe(status);
    const text = await res.text();
    return (
      res.headers.get("content-type")?.includes("json") && text
        ? JSON.parse(text)
        : text
    ) as T;
  };
}

/** Client is what `client` returns. */
export type Client = ReturnType<typeof client>;
