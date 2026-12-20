import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { fetchAccountQuotas } from "../../src/providers/accounts.js";
import {
  createOpenCodeGoAdapter,
  createOpencodeGoAuthCredentialSource,
  OPENCODE_GO_CREDENTIAL_SOURCE,
  OPENCODE_GO_DB_CREDENTIAL_SOURCE,
  PI_OPENCODE_GO_SOURCE,
  type NamedOpenCodeGoCredentialSource,
} from "../../src/providers/opencode-go.js";

const OPTIONS = { allowKeychainPrompt: false, refreshCredentials: false };

const createdDirs: string[] = [];
const originalXdgDataHome = process.env.XDG_DATA_HOME;
const originalPiOptIn = process.env.QUOTA_AXI_OPENCODE_GO_PI_AUTH;

/** Point the opencode store at a fresh directory holding these entries. */
function store(entries: Record<string, string>): void {
  const dir = mkdtempSync(join(tmpdir(), "opencode-go-accounts-"));
  createdDirs.push(dir);
  mkdirSync(join(dir, "opencode"), { recursive: true });
  writeFileSync(
    join(dir, "opencode", "auth.json"),
    JSON.stringify(
      Object.fromEntries(
        Object.entries(entries).map(([name, key]) => [
          name,
          { type: "api_key", key },
        ]),
      ),
    ),
  );
  process.env.XDG_DATA_HOME = dir;
}

/** Answer each key with its own usage reading; anything else is unauthorized. */
function usageFetch(
  percentByKey: Record<string, number>,
): typeof globalThis.fetch {
  return async (
    _input: string | URL | Request,
    init?: RequestInit,
  ): Promise<Response> => {
    const authorization = new Headers(init?.headers).get("Authorization") ?? "";
    const percent = percentByKey[authorization.replace(/^Bearer /, "")];
    if (percent === undefined) return new Response("{}", { status: 401 });
    return new Response(
      JSON.stringify({
        usage: { weekly: { percent, resetsAt: "2026-10-12T00:00:00Z" } },
      }),
      { status: 200 },
    );
  };
}

/** A stand-in for the database or Pi source that holds this key. */
function fixedSource(
  name: string,
  key: string,
): NamedOpenCodeGoCredentialSource {
  const path = `/synthetic/${name}`;
  return {
    name,
    source: {
      resolve: () => ({ status: "available", key, path }),
      inspect: () => ({ status: "available", path }),
    },
  };
}

function authJsonSource(): NamedOpenCodeGoCredentialSource {
  return {
    name: OPENCODE_GO_CREDENTIAL_SOURCE,
    source: createOpencodeGoAuthCredentialSource(),
  };
}

afterEach(() => {
  for (const dir of createdDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
  if (originalXdgDataHome === undefined) delete process.env.XDG_DATA_HOME;
  else process.env.XDG_DATA_HOME = originalXdgDataHome;
  if (originalPiOptIn === undefined) {
    delete process.env.QUOTA_AXI_OPENCODE_GO_PI_AUTH;
  } else {
    process.env.QUOTA_AXI_OPENCODE_GO_PI_AUTH = originalPiOptIn;
  }
});

describe("OpenCode Go subscription lanes", () => {
  it("reads each sibling entry as its own lane", async () => {
    store({ "opencode-go": "key-primary", "opencode-go-2": "key-second" });
    const adapter = createOpenCodeGoAdapter({
      fetch: usageFetch({ "key-primary": 21, "key-second": 64 }),
    });

    const reports = await fetchAccountQuotas(adapter, OPTIONS);

    expect(reports.map((report) => report.accountKey)).toEqual([
      "opencode-go",
      "opencode-go-2",
    ]);
    expect(
      reports.map((report) => report.windows[0]?.percentRemaining),
    ).toEqual([79, 36]);
    expect(reports.map((report) => report.accountKeys)).toEqual([
      ["opencode-go"],
      ["opencode-go-2"],
    ]);
  });

  it("reports a rejected sibling as its own failed lane", async () => {
    store({ "opencode-go": "key-primary", "opencode-go-2": "key-dead" });
    const adapter = createOpenCodeGoAdapter({
      fetch: usageFetch({ "key-primary": 21 }),
    });

    const reports = await fetchAccountQuotas(adapter, OPTIONS);

    expect(reports.map((report) => report.accountKey)).toEqual([
      "opencode-go",
      "opencode-go-2",
    ]);
    expect(reports[1]?.state.status).toBe("auth_required");
  });

  it("keeps the legacy single lane for one entry", async () => {
    store({ "opencode-go": "key-primary" });
    const adapter = createOpenCodeGoAdapter({
      fetch: usageFetch({ "key-primary": 21 }),
    });

    expect(await adapter.discoverAccounts?.()).toBeUndefined();
    const reports = await fetchAccountQuotas(adapter, OPTIONS);
    expect(reports).toHaveLength(1);
    expect(reports[0]?.accountKey).toBeUndefined();
  });

  it("does not report one subscription twice when entries repeat a key", async () => {
    store({ "opencode-go": "key-primary", "opencode-go-2": "key-primary" });
    const adapter = createOpenCodeGoAdapter({
      fetch: usageFetch({ "key-primary": 21 }),
    });

    expect(await adapter.discoverAccounts?.()).toBeUndefined();
    expect(await fetchAccountQuotas(adapter, OPTIONS)).toHaveLength(1);
  });

  it("skips an entry with no usable key instead of failing the report", async () => {
    store({ "opencode-go": "key-primary", "opencode-go-2": "" });
    const adapter = createOpenCodeGoAdapter({
      fetch: usageFetch({ "key-primary": 21 }),
    });

    expect(await adapter.discoverAccounts?.()).toBeUndefined();
    expect(await fetchAccountQuotas(adapter, OPTIONS)).toHaveLength(1);
  });

  it("reads named siblings, not only numbered ones", async () => {
    store({
      "opencode-go-dnth": "key-primary",
      "opencode-go-work": "key-work",
    });
    const adapter = createOpenCodeGoAdapter({
      fetch: usageFetch({ "key-primary": 21, "key-work": 64 }),
    });

    const reports = await fetchAccountQuotas(adapter, OPTIONS);

    expect(reports.map((report) => report.accountKey)).toEqual([
      "opencode-go-dnth",
      "opencode-go-work",
    ]);
    expect(
      reports.map((report) => report.windows[0]?.percentRemaining),
    ).toEqual([79, 36]);
  });

  it("reports a lone renamed sibling instead of falling back to the missing primary", async () => {
    store({ "opencode-go-dnth": "key-primary" });
    const adapter = createOpenCodeGoAdapter({
      fetch: usageFetch({ "key-primary": 21 }),
    });

    const reports = await fetchAccountQuotas(adapter, OPTIONS);

    expect(reports).toHaveLength(1);
    expect(reports[0]?.state.status).toBe("fresh");
    expect(reports[0]?.accountKeys).toEqual(["opencode-go-dnth"]);
  });
  it("keeps the database login as the primary lane beside a sibling", async () => {
    store({ "opencode-go": "key-stale", "opencode-go-work": "key-work" });
    const adapter = createOpenCodeGoAdapter({
      credentialSources: [
        fixedSource(OPENCODE_GO_DB_CREDENTIAL_SOURCE, "key-db"),
        authJsonSource(),
      ],
      fetch: usageFetch({ "key-db": 21, "key-work": 64 }),
    });

    const reports = await fetchAccountQuotas(adapter, OPTIONS);

    expect(reports.map((report) => report.accountKey)).toEqual([
      "opencode-go",
      "opencode-go-work",
    ]);
    expect(reports.map((report) => report.state.status)).toEqual([
      "fresh",
      "fresh",
    ]);
    expect(
      reports.map((report) => report.windows[0]?.percentRemaining),
    ).toEqual([79, 36]);
  });

  it("keeps the opted-in Pi entry on the primary lane, not the sibling", async () => {
    store({ "opencode-go-work": "key-work" });
    const adapter = createOpenCodeGoAdapter({
      credentialSources: [
        fixedSource(PI_OPENCODE_GO_SOURCE, "key-pi"),
        authJsonSource(),
      ],
      fetch: usageFetch({ "key-pi": 21, "key-work": 64 }),
    });

    const reports = await fetchAccountQuotas(adapter, OPTIONS);

    expect(reports.map((report) => report.accountKey)).toEqual([
      "opencode-go",
      "opencode-go-work",
    ]);
    expect(
      reports.map((report) => report.windows[0]?.percentRemaining),
    ).toEqual([79, 36]);
  });

  it("drops a sibling that repeats the database key", async () => {
    store({ "opencode-go-work": "key-db" });
    const adapter = createOpenCodeGoAdapter({
      credentialSources: [
        fixedSource(OPENCODE_GO_DB_CREDENTIAL_SOURCE, "key-db"),
        authJsonSource(),
      ],
      fetch: usageFetch({ "key-db": 21 }),
    });

    expect(await adapter.discoverAccounts?.()).toBeUndefined();
    expect(await fetchAccountQuotas(adapter, OPTIONS)).toHaveLength(1);
  });

  it("keeps the legacy opencode entry on the primary lane", async () => {
    store({ opencode: "key-legacy", "opencode-go-2": "key-second" });
    const adapter = createOpenCodeGoAdapter({
      fetch: usageFetch({ "key-legacy": 21, "key-second": 64 }),
    });

    const reports = await fetchAccountQuotas(adapter, OPTIONS);

    expect(reports.map((report) => report.accountKey)).toEqual([
      "opencode-go",
      "opencode-go-2",
    ]);
    expect(
      reports.map((report) => report.windows[0]?.percentRemaining),
    ).toEqual([79, 36]);
  });
});
