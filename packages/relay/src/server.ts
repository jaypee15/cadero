import Fastify, { type FastifyInstance, type FastifyReply } from "fastify";
import websocket from "@fastify/websocket";
import { Redis } from "ioredis";
import { randomBytes } from "node:crypto";
import {
  AuthUnavailableError,
  createVerifyUser,
  exchangeOAuthCode,
  OAUTH_STATE_TTL_SECONDS,
  SESSION_TTL_SECONDS,
  verifyGitHubUser,
  type OAuthConfig,
} from "./auth.js";
import { createRoomStore } from "./rooms.js";
import { registerStreamRoute } from "./socket.js";
import type { VerifyUser } from "./socket.js";

export interface ServerOptions {
  redisUrl: string;
  verifyUser?: VerifyUser;
  oauth?: OAuthConfig;
  // Injectable OAuth session/state store (tests inject a fake to shape
  // failures). Default: an ioredis client on options.redisUrl.
  oauthStore?: {
    del(key: string): Promise<number>;
    set(key: string, value: string, mode: "EX", ttl: number): Promise<unknown>;
  };
}

// A GitHub outage is not a bad token: 401 makes clients drop their token, so
// it is reserved for tokens GitHub actually rejected.
function rejectAuth(reply: FastifyReply, err: unknown): FastifyReply {
  if (err instanceof AuthUnavailableError) {
    return reply.code(503).send({ error: "auth unavailable" });
  }
  return reply.code(401).send({ error: "unauthorized" });
}

export function createServer(options: ServerOptions): FastifyInstance {
  const app = Fastify({ logger: false });
  const redis = new Redis(options.redisUrl, {
    lazyConnect: true,
    enableOfflineQueue: false,
    maxRetriesPerRequest: 1,
  });
  redis.on("error", () => {
    // Health endpoint reports status; connection errors stay silent here
    // so unauthenticated callers learn nothing beyond up or down.
  });

  // Warm the connection eagerly so the first /health check reports truthfully
  // instead of "down" while lazyConnect's first ping is still dialing.
  void redis.connect().catch(() => {});

  const defaultVerify = options.verifyUser ? null : createVerifyUser(options.redisUrl);
  const verifyUser = options.verifyUser ?? defaultVerify!;

  void app.register(async (app) => {
    await app.register(websocket);
    registerStreamRoute(app, options.redisUrl, verifyUser);
  });

  app.get("/health", async () => {
    // Give an in-flight warm-up a bounded chance to finish (and retry the
    // dial if it already failed) before declaring Redis down.
    const deadline = Date.now() + 1500;
    while ((redis.status as string) !== "ready" && Date.now() < deadline) {
      if (redis.status === "wait" || redis.status === "end") {
        await redis.connect().catch(() => {});
      }
      if ((redis.status as string) !== "ready") {
        await new Promise((resolve) => setTimeout(resolve, 100));
      }
    }
    try {
      await redis.ping();
      return { status: "ok", redis: "up" as const };
    } catch {
      return { status: "ok", redis: "down" as const };
    }
  });

  app.post("/v1/pair", async (request, reply) => {
    const auth = request.headers.authorization ?? "";
    const token = auth.startsWith("Bearer ") ? auth.slice(7) : "";
    try {
      await verifyUser(token);
    } catch (err) {
      return rejectAuth(reply, err);
    }
    let room_id: string;
    try {
      const store = createRoomStore(options.redisUrl);
      try {
        room_id = await store.createRoom();
      } finally {
        store.disconnect();
      }
    } catch {
      return reply.code(503).send({ error: "relay unavailable" });
    }
    return { room_id };
  });

  app.post("/v1/machines", async (request, reply) => {
    const auth = request.headers.authorization ?? "";
    const token = auth.startsWith("Bearer ") ? auth.slice(7) : "";
    let login: string;
    try {
      login = await verifyUser(token);
    } catch (err) {
      return rejectAuth(reply, err);
    }
    let room_id: string;
    try {
      const store = createRoomStore(options.redisUrl);
      try {
        room_id = await store.createMachineRoom(login);
      } finally {
        store.disconnect();
      }
    } catch {
      return reply.code(503).send({ error: "relay unavailable" });
    }
    return { room_id };
  });

  const oauthRedis = new Redis(options.redisUrl, { maxRetriesPerRequest: 3 });
  oauthRedis.on("error", () => {
    // OAuth state writes/reads fail closed via route handlers; connection
    // errors stay silent here.
  });
  const oauthStore = options.oauthStore ?? oauthRedis;

  app.get("/v1/oauth/login", async (_request, reply) => {
    if (!options.oauth) {
      return reply.code(503).send({ error: "oauth not configured" });
    }
    const state = randomBytes(16).toString("hex");
    try {
      await oauthStore.set(`cadero:oauth:state:${state}`, "1", "EX", OAUTH_STATE_TTL_SECONDS);
    } catch {
      return reply.code(503).send({ error: "relay unavailable" });
    }
    const authorize = new URL("https://github.com/login/oauth/authorize");
    authorize.searchParams.set("client_id", options.oauth.clientId);
    authorize.searchParams.set("redirect_uri", `${options.oauth.publicUrl}/v1/oauth/callback`);
    authorize.searchParams.set("scope", "read:user");
    authorize.searchParams.set("state", state);
    return reply.redirect(authorize.toString());
  });

  app.get<{ Querystring: { code?: string; state?: string } }>(
    "/v1/oauth/callback",
    async (request, reply) => {
      if (!options.oauth) {
        return reply.code(503).send({ error: "oauth not configured" });
      }
      const { code, state } = request.query;
      if (!code || !state) {
        return reply.code(400).send({ error: "invalid state" });
      }
      let deleted: number;
      try {
        deleted = await oauthStore.del(`cadero:oauth:state:${state}`);
      } catch {
        return reply.code(503).send({ error: "relay unavailable" });
      }
      if (deleted !== 1) {
        return reply.code(400).send({ error: "invalid state" });
      }
      try {
        const githubToken = await exchangeOAuthCode(options.oauth, code);
        const login = await verifyGitHubUser(githubToken, options.oauth.fetchImpl);
        const token = `cadero_${randomBytes(16).toString("hex")}`;
        // The state was already consumed above: a Redis failure from here on
        // is an availability problem, not an auth one — 503, and the user
        // can simply retry the whole flow after the blip.
        try {
          await oauthStore.set(`cadero:session:${token}`, login, "EX", SESSION_TTL_SECONDS);
        } catch {
          return reply.code(503).send({ error: "relay unavailable" });
        }
        const target = new URL(options.oauth.appUrl);
        target.hash = `token=${token}`;
        return reply.redirect(target.toString());
      } catch {
        return reply.code(401).send({ error: "oauth exchange failed" });
      }
    },
  );

  app.addHook("onClose", async () => {
    redis.disconnect();
    oauthRedis.disconnect();
    if (defaultVerify) defaultVerify.disconnect();
  });

  return app;
}
