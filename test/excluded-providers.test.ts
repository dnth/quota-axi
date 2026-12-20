import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { main } from "../src/cli.js";
import { readExcludedProviders } from "../src/lib/user-config.js";
import { PROVIDERS } from "../src/providers/index.js";
import {
  PROVIDER_IDS,
  type ProviderAdapter,
  type ProviderId,
  type ProviderQuota,
} from "../src/types.js";

const originalAdapters = new Map(PROVIDER_IDS.map((id) => [id, PROVIDERS[id]]));
const originalXdgCacheHome = process.env.XDG_CACHE_HOME;
const originalXdgConfigHome = process.env.XDG_CONFIG_HOME;
let tempDir: string | undefined;
let devinReads = 0;

beforeEach(() => {
  devinReads = 0;
  tempDir = mkdtempSync(join(tmpdir(), "quota-axi-exclude-"));
  process.env.XDG_CACHE_HOME = join(tempDir, "cache");
  process.env.XDG_CONFIG_HOME = join(tempDir, "config");
  mkdirSync(process.env.XDG_CACHE_HOME, { mode: 0o700, recursive: true });
  mkdirSync(process.env.XDG_CONFIG_HOME, { mode: 0o700, recursive: true });
  for (const id of PROVIDER_IDS)
    PROVIDERS[id] = stubAdapter(id, () => {
      if (id === "devin") devinReads += 1;
    });
});

afterEach(() => {
  for (const [id, adapter] of originalAdapters) PROVIDERS[id] = adapter;
  if (originalXdgCacheHome === undefined) delete process.env.XDG_CACHE_HOME;
  else process.env.XDG_CACHE_HOME = originalXdgCacheHome;
  if (originalXdgConfigHome === undefined) delete process.env.XDG_CONFIG_HOME;
  else process.env.XDG_CONFIG_HOME = originalXdgConfigHome;
  if (tempDir) rmSync(tempDir, { force: true, recursive: true });
  tempDir = undefined;
  process.exitCode = undefined;
});

function stubAdapter(
  provider: ProviderId,
  onRead: () => void,
): ProviderAdapter {
  return {
    id: provider,
    label: provider,
    async fetchQuota() {
      onRead();
      return {
        provider,
        label: provider,
        source: "api",
        plan: "test",
        windows: [
          {
            id: "weekly",
            label: "week",
            kind: "weekly",
            percentUsed: 10,
            percentRemaining: 90,
            windowSeconds: 604_800,
          },
        ],
        state: {
          status: "fresh",
          stale: false,
          authStatus: "usable",
          refreshedAt: "2026-10-01T00:00:00.000Z",
          sourcesTried: ["test"],
        },
      } satisfies ProviderQuota;
    },
    async inspectAuth() {
      return { provider, sources: [] };
    },
  };
}

function configFilePath(): string {
  return join(process.env.XDG_CONFIG_HOME ?? "", "quota-axi", "config.json");
}

function writeConfig(text: string): void {
  mkdirSync(join(process.env.XDG_CONFIG_HOME ?? "", "quota-axi"), {
    recursive: true,
  });
  writeFileSync(configFilePath(), text);
}

async function capture(argv: string[]): Promise<string> {
  const chunks: string[] = [];
  await main({
    argv,
    binPath: "quota-axi",
    stdout: {
      write(chunk) {
        chunks.push(String(chunk));
        return true;
      },
    },
  });
  return chunks.join("");
}

describe("providers.exclude preference", () => {
  it("keeps an excluded provider out of the default quota scope", async () => {
    writeConfig('{"providers":{"exclude":["devin"]}}');

    const toon = await capture([]);
    expect(toon).toContain("claude");
    expect(toon).not.toContain("devin");
    expect(devinReads).toBe(0);

    for (const flags of [["--json"], ["--json", "--full"]]) {
      const report = JSON.parse(await capture(flags)) as {
        providers: { provider: string }[];
      };
      expect(report.providers.map((lane) => lane.provider)).not.toContain(
        "devin",
      );
    }
    expect(devinReads).toBe(0);
  });

  it("still reads an excluded provider that --provider names", async () => {
    writeConfig('{"providers":{"exclude":["devin"]}}');

    const toon = await capture(["--provider", "devin"]);
    expect(toon).toContain("devin");
    expect(devinReads).toBe(1);

    const report = JSON.parse(
      await capture(["--provider", "devin", "--json"]),
    ) as { providers: { provider: string }[] };
    expect(report.providers.map((lane) => lane.provider)).toContain("devin");
  });

  it("applies to the auth and models default scopes", async () => {
    writeConfig('{"providers":{"exclude":["devin","claude"]}}');

    const auth = JSON.parse(await capture(["auth", "--json"])) as {
      auth: { provider: string }[];
    };
    const authProviders = auth.auth.map((report) => report.provider);
    expect(authProviders).toContain("codex");
    expect(authProviders).not.toContain("devin");
    expect(authProviders).not.toContain("claude");

    const models = await capture(["models"]);
    expect(models).not.toContain("claude");

    writeConfig("{}");
    expect(await capture(["models"])).toContain("claude");
  });

  it("excludes nothing for invalid or unknown values", async () => {
    for (const text of [
      '{"providers":{"exclude":"devin"}}',
      '{"providers":{"exclude":["not-a-provider"]}}',
      "not json",
    ]) {
      writeConfig(text);
      expect(await capture(["--json"]), text).toContain("devin");
    }
    expect(devinReads).toBe(3);
  });

  it("still honors valid ids beside an invalid entry", async () => {
    writeConfig('{"providers":{"exclude":["devin",7]}}');
    expect(await capture(["--json"])).not.toContain("devin");
    expect(devinReads).toBe(0);
  });

  it("reads the preference once, deduplicated, in first-seen order", () => {
    writeConfig('{"providers":{"exclude":["devin","mimo","devin","nope"]}}');
    expect(readExcludedProviders(configFilePath())).toEqual(["devin", "mimo"]);
    expect(readExcludedProviders(join(tempDir ?? "", "missing.json"))).toEqual(
      [],
    );
  });
});
