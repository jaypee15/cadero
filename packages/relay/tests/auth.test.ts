import { describe, expect, it } from "vitest";
import { createRoomStore } from "../src/rooms.js";
import { AuthUnavailableError, pairRoom, verifyGitHubUser } from "../src/auth.js";

const redisUrl = "redis://127.0.0.1:6379";

function fakeGitHub(status: number, body: unknown): typeof fetch {
  return (async () =>
    new Response(JSON.stringify(body), { status })) as typeof fetch;
}

describe("auth", () => {
  it("returns the GitHub login for a valid token", async () => {
    const fetchImpl = fakeGitHub(200, { login: "octocat" });
    await expect(verifyGitHubUser("valid-token", fetchImpl)).resolves.toBe("octocat");
  });

  it("rejects an invalid token", async () => {
    const fetchImpl = fakeGitHub(401, {});
    await expect(verifyGitHubUser("bad-token", fetchImpl)).rejects.toThrow(
      "GitHub auth failed",
    );
  });

  it("classifies 401 and 403 as a rejected token, not an outage", async () => {
    for (const status of [401, 403]) {
      const err = await verifyGitHubUser("bad-token", fakeGitHub(status, {})).catch((e: unknown) => e);
      expect(err).toBeInstanceOf(Error);
      expect(err).not.toBeInstanceOf(AuthUnavailableError);
    }
  });

  it("classifies 5xx, 429, rate-limited 403 and network errors as verification unavailable", async () => {
    for (const status of [500, 502, 503, 429]) {
      await expect(verifyGitHubUser("t", fakeGitHub(status, {}))).rejects.toBeInstanceOf(
        AuthUnavailableError,
      );
    }
    const rateLimited = (async () =>
      new Response("{}", { status: 403, headers: { "x-ratelimit-remaining": "0" } })) as typeof fetch;
    await expect(verifyGitHubUser("t", rateLimited)).rejects.toBeInstanceOf(AuthUnavailableError);
    const offline = (async () => {
      throw new TypeError("fetch failed");
    }) as typeof fetch;
    await expect(verifyGitHubUser("t", offline)).rejects.toBeInstanceOf(AuthUnavailableError);
  });

  it("pairs an authenticated user to a fresh room", async () => {
    const fetchImpl = fakeGitHub(200, { login: "octocat" });
    const store = createRoomStore(redisUrl);
    const { room_id } = await pairRoom(store, "valid-token", fetchImpl);
    expect(room_id).toMatch(/^room_[0-9a-f]{16}$/);
    expect(await store.roomExists(room_id)).toBe(true);
    store.disconnect();
  });
});
