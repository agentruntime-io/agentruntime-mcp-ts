/**
 * Control answers Cache-Control: no-store for a persistent agent's connector token: every call asks
 * Control again, so a revoked agent's next call fails instead of running on a cached config. Mirrors
 * agentruntime-mcp-go's config_cache_test.go.
 */
import http from "node:http";
import type { AddressInfo } from "node:net";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import {
  configCacheKey,
  fetchControlConfigCached,
  putConfigCacheEntry,
  resetConfigCacheForTest,
} from "./config_cache.js";
import { controlNoStore, fetchControlPayload } from "./control_client.js";
import { ControlError } from "./errors.js";

const schema = { api_key: { type: "string" } };
const ctx = { instance_id: "inst-1", tool_name: "send" };

const control = {
  calls: 0,
  cacheControl: [] as string[],
  revoked: false,
  /** Runs when a request arrives; the answer waits for it. */
  onRequest: async (): Promise<void> => {},
};

let server: http.Server;

beforeAll(async () => {
  server = http.createServer((req, res) => {
    req.resume();
    req.on("end", async () => {
      control.calls += 1;
      await control.onRequest();
      if (control.cacheControl.length) res.setHeader("Cache-Control", control.cacheControl);
      res.statusCode = control.revoked ? 403 : 200;
      res.end(
        JSON.stringify(control.revoked ? { error: "agent_suspended" } : { config: { api_key: "secret" } })
      );
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
});

afterAll(async () => {
  server.closeAllConnections();
  await new Promise((resolve) => server.close(resolve));
});

beforeEach(() => {
  resetConfigCacheForTest();
  Object.assign(control, { calls: 0, cacheControl: [], revoked: false, onRequest: async () => {} });
  process.env.MCP_CONTROL_SERVER_URL = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  process.env.MCP_CONFIG_CACHE_TTL_SEC = "120";
  process.env.MCP_CONFIG_RETRY_BUDGET_SEC = "1";
});

afterEach(() => {
  delete process.env.MCP_CONTROL_SERVER_URL;
  delete process.env.MCP_CONFIG_CACHE_TTL_SEC;
  delete process.env.MCP_CONFIG_RETRY_BUDGET_SEC;
});

const fetchConfig = () => fetchControlConfigCached("agent-tok", schema, ctx);

describe("config cache and Cache-Control: no-store", () => {
  it("never caches a no-store answer, so a revocation is seen on the next call", async () => {
    control.cacheControl = ["no-store"];
    for (let i = 0; i < 3; i++) {
      expect(await fetchConfig()).toEqual({ api_key: "secret" });
    }
    expect(control.calls).toBe(3);

    control.revoked = true;
    const refused = await fetchConfig().catch((e: unknown) => e);
    expect(refused).toBeInstanceOf(ControlError);
    expect((refused as ControlError).status).toBe(403);
    expect(control.calls).toBe(4);
  });

  it.each([[[]], [["max-age=60"]]])("keeps caching unchanged for Cache-Control %j", async (cacheControl) => {
    control.cacheControl = cacheControl;
    for (let i = 0; i < 3; i++) {
      expect(await fetchConfig()).toEqual({ api_key: "secret" });
    }
    expect(control.calls).toBe(1);
    control.revoked = true;
    expect(await fetchConfig()).toEqual({ api_key: "secret" });
  });

  it("shares one fetch with the callers that joined it and keeps nothing", async () => {
    control.cacheControl = ["no-store"];
    let release!: () => void;
    const held = new Promise<void>((resolve) => (release = resolve));
    control.onRequest = () => held;

    const callers = [fetchConfig(), fetchConfig(), fetchConfig(), fetchConfig()];
    release();
    expect(await Promise.all(callers)).toEqual(Array(4).fill({ api_key: "secret" }));
    expect(control.calls).toBe(1);

    control.revoked = true;
    await expect(fetchConfig()).rejects.toBeInstanceOf(ControlError);
    expect(control.calls).toBe(2);
  });

  it("drops an older entry on a no-store answer", async () => {
    control.cacheControl = ["no-store"];
    // Another answer is stored while this fetch is on the wire.
    control.onRequest = async () => putConfigCacheEntry(configCacheKey("agent-tok", schema, ctx), { api_key: "older" });
    expect(await fetchConfig()).toEqual({ api_key: "secret" });

    control.onRequest = async () => {};
    expect(await fetchConfig()).toEqual({ api_key: "secret" });
    expect(control.calls).toBe(2);
  });

  it("reports no-store on the payload, across repeated headers", async () => {
    expect((await fetchControlPayload("agent-tok", schema, ctx)).noStore).toBe(false);
    control.cacheControl = ["private", "No-Store"];
    expect((await fetchControlPayload("agent-tok", schema, ctx)).noStore).toBe(true);
  });

  it.each([
    [null, false],
    ["", false],
    ["no-store", true],
    ["private, no-store", true],
    ["No-Cache", true],
    ["max-age=60", false],
  ])("controlNoStore(%j) is %s", (value, want) => {
    expect(controlNoStore(value)).toBe(want);
  });
});
