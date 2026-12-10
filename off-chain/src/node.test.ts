import { KoiosProvider, YaciProvider } from "@meshsdk/core";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { createProvider, getChainNowMs, loadEnv } from "./node.js";

// Provider wiring: Koios Preprod is the public fallback when no devnet is up
// (INDEXER_URL blank), and it needs no API key — only a wallet mnemonic.
// These tests touch process.env only; they make no network calls.

const FAKE_MNEMONIC = "abandon ".repeat(23) + "about";
const ENV_KEYS = [
  "MNEMONIC",
  "INDEXER_URL",
  "CARDANO_NETWORK",
  "KOIOS_PREPROD_URL",
  "DEMETER_API_KEY",
  "YACI_ADMIN_URL",
] as const;

let saved: Record<string, string | undefined> = {};

beforeEach(() => {
  saved = {};
  for (const key of ENV_KEYS) saved[key] = process.env[key];
});

afterEach(() => {
  for (const key of ENV_KEYS) {
    if (saved[key] === undefined) delete process.env[key];
    else process.env[key] = saved[key];
  }
});

describe("provider wiring (Koios fallback)", () => {
  it("picks Koios Preprod when INDEXER_URL is blank, with no key", () => {
    process.env.MNEMONIC = FAKE_MNEMONIC;
    process.env.INDEXER_URL = "";
    delete process.env.DEMETER_API_KEY;

    const result = loadEnv();
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.env.provider.kind).toBe("koios");
    if (result.env.provider.kind !== "koios") return;
    expect(result.env.provider.url).toContain("koios.rest");
    expect(result.env.network).toBe("preprod");
  });

  it("needs only MNEMONIC on the Koios path (no DEMETER_API_KEY)", () => {
    delete process.env.MNEMONIC;
    process.env.INDEXER_URL = "";
    delete process.env.DEMETER_API_KEY;

    // Hermetic: pass a non-existent env file so the deployer mnemonic in
    // the real off-chain/.env.local (created 10 Des 22:29 WIB) cannot leak
    // into this test through dotenv.
    const result = loadEnv([".env.does-not-exist"]);
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.missing).toContain("MNEMONIC");
    expect(result.missing.join(" ")).not.toMatch(/DEMETER|BLOCKFROST/i);
  });

  it("createProvider builds a KoiosProvider for kind koios", () => {
    const provider = createProvider({
      kind: "koios",
      url: "https://preprod.koios.rest/api/v1",
    });
    expect(provider).toBeInstanceOf(KoiosProvider);
  });

  it("Koios provider sends NO Authorization header on the keyless public tier", () => {
    // Regression test (10 Des 2026): Mesh's URL form always sets
    // `Authorization: Bearer undefined` (no token arg), which Koios rejects
    // with 403 "Unauthorized Auth Token". The keyless public tier must send
    // no Authorization header at all. Access the axios instance through a
    // cast — the header is an implementation detail, but it is exactly the
    // thing Koios rejects on.
    const provider = createProvider({
      kind: "koios",
      url: "https://preprod.koios.rest/api/v1",
    });
    const headers = (
      provider as unknown as {
        _axiosInstance: { defaults: { headers: Record<string, unknown> } };
      }
    )._axiosInstance.defaults.headers;
    // axios keeps create-time headers as plain properties here (no .get()).
    expect(headers.Authorization).toBeUndefined();
    const common = headers.common as Record<string, unknown> | undefined;
    expect(common?.Authorization).toBeUndefined();
  });

  it("createProvider still builds a YaciProvider for kind yaci", () => {
    const provider = createProvider({
      kind: "yaci",
      url: "http://localhost:8080",
    });
    expect(provider).toBeInstanceOf(YaciProvider);
  });
});

describe("getChainNowMs (chain time for validity bounds)", () => {
  type ProviderStub = Parameters<typeof getChainNowMs>[0];

  it("uses the tip block time when the provider serves it", async () => {
    const provider = {
      get: async (url: string) => {
        expect(url).toBe("tip");
        return [{ block_time: 1796917000 }];
      },
    } as unknown as ProviderStub;
    await expect(getChainNowMs(provider)).resolves.toBe(1796917000000);
  });

  it("falls back to wall clock minus 2 minutes when the tip fails", async () => {
    const provider = {
      get: async () => {
        throw new Error("no tip");
      },
    } as unknown as ProviderStub;
    const before = Date.now();
    const got = await getChainNowMs(provider);
    expect(got).toBeGreaterThanOrEqual(before - 125_000);
    expect(got).toBeLessThanOrEqual(before - 115_000);
  });
});
