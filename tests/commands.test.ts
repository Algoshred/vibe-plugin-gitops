import { describe, expect, test } from "bun:test";

import { redactSecretInMessage, resolveAuthToken } from "../src/commands.js";

async function* chunksFrom(text: string): AsyncGenerator<string> {
  yield text;
}

describe("BOFF-17638: GitOps CLI secure PAT ingestion", () => {
  const synthToken = ["synth", "pat", "token", "9876543210"].join("_");

  test("reads token from stdin via --token-stdin without exposing CLI args", async () => {
    const token = await resolveAuthToken({
      provider: "github",
      tokenStdin: true,
      stdin: chunksFrom(`${synthToken}\n`),
      isTTY: false,
    });
    expect(token).toBe(synthToken);
  });

  test("reads token from named environment variable via --token-env", async () => {
    const token = await resolveAuthToken({
      provider: "gitlab",
      tokenEnv: "MY_GITLAB_PAT",
      env: { MY_GITLAB_PAT: `  ${synthToken}  ` },
      isTTY: true,
    });
    expect(token).toBe(synthToken);
  });

  test("reads token from VIBE_GITOPS_<PROVIDER>_TOKEN or VIBE_GITOPS_TOKEN", async () => {
    const fromProviderEnv = await resolveAuthToken({
      provider: "github",
      env: { VIBE_GITOPS_GITHUB_TOKEN: synthToken },
      isTTY: true,
    });
    expect(fromProviderEnv).toBe(synthToken);

    const fromGenericEnv = await resolveAuthToken({
      provider: "bitbucket",
      env: { VIBE_GITOPS_TOKEN: synthToken },
      isTTY: true,
    });
    expect(fromGenericEnv).toBe(synthToken);
  });

  test("falls back to hidden interactive prompt on TTY when no flag/env is set", async () => {
    let prompted = "";
    const token = await resolveAuthToken({
      provider: "github",
      env: {},
      isTTY: true,
      promptHidden: async (msg) => {
        prompted = msg;
        return synthToken;
      },
    });
    expect(prompted).toContain("github");
    expect(token).toBe(synthToken);
  });

  test("emits deprecation warning when positional token is supplied", async () => {
    const warnings: string[] = [];
    const token = await resolveAuthToken({
      provider: "github",
      positionalToken: synthToken,
      warn: (m) => warnings.push(m),
    });
    expect(token).toBe(synthToken);
    expect(warnings.some((w) => /deprecated/i.test(w))).toBe(true);
    expect(warnings.join("\n")).not.toContain(synthToken);
  });

  test("rejects missing or empty token sources without echoing secrets", async () => {
    await expect(
      resolveAuthToken({
        provider: "github",
        tokenStdin: true,
        stdin: chunksFrom("   \n"),
      }),
    ).rejects.toThrow(/No token received/);

    await expect(
      resolveAuthToken({
        provider: "github",
        tokenEnv: "UNSET_TOKEN_VAR",
        env: {},
      }),
    ).rejects.toThrow(/UNSET_TOKEN_VAR/);
  });

  test("redactSecretInMessage strips token values from error strings", () => {
    const raw = `POST /github/auth failed (400): rejected token ${synthToken}`;
    const cleaned = redactSecretInMessage(raw, synthToken);
    expect(cleaned).not.toContain(synthToken);
    expect(cleaned).toContain("[REDACTED]");
  });
});
