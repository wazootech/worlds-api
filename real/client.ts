import { expect } from "vitest";

/** Send makes one request to a server. */
export type Send = (path: string, init: RequestInit) => Promise<Response>;

/** Answer holds the fields these tests read from either API. */
export type Answer = {
  connection: {
    state: string;
    accountId: string | null;
    searchByMeaning: boolean;
    resources: { databaseId: string | null } | null;
  } | null;
  world: { id: string; storageLocation?: string };
  token: { token: string };
  results: { bindings: { n: { value: string } }[] };
  mode?: string;
  status?: string;
};

/** The body as JSON when it is that, else as text. */
async function bodyOf(res: Response): Promise<unknown> {
  const text = await res.text();
  const json = res.headers.get("content-type")?.includes("json") && text;
  return json ? JSON.parse(text) : text;
}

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
    const answer = await bodyOf(res);
    // Only the code of an error is shown, because the logs are public.
    const { error } = Object(answer) as { error?: { code?: string } };
    expect(res.status, `${method} ${path} ${error?.code ?? ""}`).toBe(status);
    return answer as T;
  };
}

/** Client is what `client` returns. */
export type Client = ReturnType<typeof client>;
