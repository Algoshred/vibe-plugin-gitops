/**
 * CLI surface for `vibe gitops`. Calls the local agent REST API so the
 * flow works whether the agent is in-process or on localhost.
 */
import { existsSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";

import type { HostServices } from "@vibecontrols/plugin-sdk/contract";

const DEFAULT_AGENT_URL = "http://localhost:3005";

function agentBaseUrl(): string {
  return process.env.AGENT_BASE_URL ?? DEFAULT_AGENT_URL;
}

function authHeaders(): Record<string, string> {
  const fromEnv = process.env.AGENT_API_KEY ?? process.env.X_AGENT_API_KEY;
  if (fromEnv) return { "x-agent-api-key": fromEnv };
  try {
    const dir =
      process.env.VIBECONTROLS_HOME ??
      join(process.cwd(), ".boff", "vibecontrols");
    const configPath = join(
      resolve(dir),
      "agents",
      process.env.VIBECONTROLS_PROFILE ?? "default",
      "config.json",
    );
    if (existsSync(configPath)) {
      const cfg = JSON.parse(readFileSync(configPath, "utf-8")) as {
        "static-api-key"?: string;
      };
      if (cfg["static-api-key"])
        return { "x-agent-api-key": cfg["static-api-key"] };
    }
  } catch {
    // best-effort; caller will see 401
  }
  return {};
}

export function redactSecretInMessage(
  message: string,
  secret?: string,
): string {
  if (!secret || secret.length === 0) return message;
  return message.split(secret).join("[REDACTED]");
}

async function readStreamText(
  stream: AsyncIterable<Buffer | Uint8Array | string>,
): Promise<string> {
  const chunks: string[] = [];
  for await (const chunk of stream) {
    chunks.push(
      typeof chunk === "string" ? chunk : Buffer.from(chunk).toString("utf-8"),
    );
  }
  return chunks.join("");
}

async function readHiddenFromTTY(promptText: string): Promise<string> {
  if (!process.stdin.isTTY) {
    throw new Error(
      "Cannot prompt interactively without a TTY. Pass --token-stdin or --token-env <VAR>.",
    );
  }
  process.stderr.write(promptText);
  const stdin = process.stdin;
  const wasRaw = Boolean(stdin.isRaw);
  stdin.setRawMode?.(true);
  stdin.resume();

  return new Promise<string>((resolveToken, rejectToken) => {
    let value = "";
    const cleanup = () => {
      stdin.off("data", onData);
      stdin.setRawMode?.(wasRaw);
      stdin.pause();
      process.stderr.write("\n");
    };
    const onData = (buf: Buffer | string) => {
      const str = typeof buf === "string" ? buf : buf.toString("utf-8");
      for (const ch of str) {
        if (ch === "\u0003") {
          cleanup();
          rejectToken(new Error("Token prompt cancelled"));
          return;
        }
        if (ch === "\r" || ch === "\n") {
          cleanup();
          resolveToken(value);
          return;
        }
        if (ch === "\u007f" || ch === "\b") {
          value = value.slice(0, -1);
          continue;
        }
        value += ch;
      }
    };
    stdin.on("data", onData);
  });
}

export interface ResolveAuthTokenOptions {
  provider: string;
  positionalToken?: string;
  tokenStdin?: boolean;
  tokenEnv?: string;
  env?: Record<string, string | undefined>;
  stdin?: AsyncIterable<Buffer | Uint8Array | string>;
  isTTY?: boolean;
  promptHidden?: (promptText: string) => Promise<string>;
  warn?: (msg: string) => void;
}

/**
 * Resolve a provider personal access token from secure sources first:
 *   1. `--token-stdin`
 *   2. `--token-env <VAR>`
 *   3. `VIBE_GITOPS_<PROVIDER>_TOKEN` or `VIBE_GITOPS_TOKEN`
 *   4. Piped stdin (non-TTY) or interactive hidden TTY prompt
 *   5. Deprecated positional CLI argument (emits warning)
 */
export async function resolveAuthToken(
  options: ResolveAuthTokenOptions,
): Promise<string> {
  const env = options.env ?? process.env;
  const warn = options.warn ?? ((m: string) => process.stderr.write(`${m}\n`));
  const stdin = options.stdin ?? process.stdin;
  const isTTY = options.isTTY ?? Boolean(process.stdin.isTTY);
  const promptHidden = options.promptHidden ?? readHiddenFromTTY;

  if (options.positionalToken !== undefined) {
    warn(
      "Warning: passing the token as a positional CLI argument is deprecated and exposes secrets in shell history and process listings. Use --token-stdin, --token-env <VAR>, or the hidden interactive prompt instead.",
    );
    const trimmed = options.positionalToken.trim();
    if (!trimmed) {
      throw new Error("Personal access token must not be empty.");
    }
    return trimmed;
  }

  if (options.tokenStdin) {
    const raw = (await readStreamText(stdin)).trim();
    if (!raw) {
      throw new Error("No token received on standard input.");
    }
    return raw;
  }

  if (options.tokenEnv) {
    const val = env[options.tokenEnv]?.trim();
    if (!val) {
      throw new Error(
        `Environment variable ${options.tokenEnv} is not set or empty.`,
      );
    }
    return val;
  }

  const providerEnvName = `VIBE_GITOPS_${options.provider.replace(/[^a-zA-Z0-9]/g, "_").toUpperCase()}_TOKEN`;
  const fromEnv = (env[providerEnvName] ?? env.VIBE_GITOPS_TOKEN)?.trim();
  if (fromEnv) {
    return fromEnv;
  }

  if (!isTTY) {
    const piped = (await readStreamText(stdin)).trim();
    if (!piped) {
      throw new Error(
        "No token provided. Pipe a token via --token-stdin, pass --token-env <VAR>, or run interactively in a TTY.",
      );
    }
    return piped;
  }

  const entered = (
    await promptHidden(`Enter personal access token for ${options.provider}: `)
  ).trim();
  if (!entered) {
    throw new Error("Personal access token must not be empty.");
  }
  return entered;
}

async function apiGet<T = unknown>(path: string): Promise<T> {
  const res = await fetch(`${agentBaseUrl()}/api/gitops${path}`, {
    headers: authHeaders(),
  });
  if (!res.ok) {
    const text = await res.text().catch(() => "");
    throw new Error(`GET ${path} failed (${res.status}): ${text}`);
  }
  return (await res.json()) as T;
}

async function apiPost<T = unknown>(
  path: string,
  body?: unknown,
  secretToRedact?: string,
): Promise<T> {
  const res = await fetch(`${agentBaseUrl()}/api/gitops${path}`, {
    method: "POST",
    headers: { "Content-Type": "application/json", ...authHeaders() },
    body: body ? JSON.stringify(body) : undefined,
  });
  if (!res.ok) {
    const text = await res.text().catch(() => "");
    throw new Error(
      redactSecretInMessage(
        `POST ${path} failed (${res.status}): ${text}`,
        secretToRedact,
      ),
    );
  }
  return (await res.json()) as T;
}

interface CommanderLike {
  command(name: string): CommanderLike;
  description(text: string): CommanderLike;
  option(flag: string, description?: string): CommanderLike;
  action<H extends (...args: never[]) => unknown>(handler: H): CommanderLike;
}

export function registerGitopsCommands(
  program: CommanderLike,
  _hostServices: HostServices,
): void {
  const cmd = program
    .command("gitops")
    .description(
      "Manage GitOps across providers (GitHub, GitLab, Bitbucket, AzDO)",
    );

  // providers
  const providersCmd = cmd
    .command("providers")
    .description("Manage GitOps providers");

  providersCmd
    .command("ls")
    .description("List registered providers and their auth state")
    .action(async () => {
      const data = await apiGet<{
        providers: Array<{
          name: string;
          isDefault: boolean;
          registered: boolean;
          authenticated: boolean;
          health: { ok: boolean; message?: string };
        }>;
      }>("/providers");
      for (const p of data.providers) {
        const star = p.isDefault ? "* " : "  ";
        const auth = p.authenticated ? "authed" : "no-auth";
        const ok = p.health.ok ? "ok" : `error (${p.health.message ?? ""})`;
        console.log(`${star}${p.name}\t[${auth}, ${ok}]`);
      }
    });

  providersCmd
    .command("set-default <name>")
    .description("Set the active provider")
    .action(async (name: string) => {
      const res = await apiPost("/providers/active", { provider: name });
      console.log(JSON.stringify(res, null, 2));
    });

  // auth
  const authCmd = cmd
    .command("auth")
    .description("Manage provider credentials");

  authCmd
    .command("set <provider> [token]")
    .description(
      "Save a PAT for the named provider (reads from --token-stdin, --token-env, env var, or hidden prompt; positional token is deprecated)",
    )
    .option("--token-stdin", "Read the personal access token from stdin")
    .option(
      "--token-env <var>",
      "Read the personal access token from the named environment variable",
    )
    .action(
      async (
        provider: string,
        positionalToken: string | undefined,
        opts: { tokenStdin?: boolean; tokenEnv?: string },
      ) => {
        const token = await resolveAuthToken({
          provider,
          positionalToken,
          tokenStdin: opts?.tokenStdin,
          tokenEnv: opts?.tokenEnv,
        });
        const res = await apiPost(
          `/${provider}/auth`,
          { kind: "pat", token },
          token,
        ).catch((err: unknown) => {
          const msg = err instanceof Error ? err.message : String(err);
          throw new Error(redactSecretInMessage(msg, token));
        });
        console.log(JSON.stringify(res, null, 2));
      },
    );

  authCmd
    .command("validate <provider>")
    .description("Validate stored credentials")
    .action(async (provider: string) => {
      const res = await apiGet(`/${provider}/auth/validate`);
      console.log(JSON.stringify(res, null, 2));
    });

  authCmd
    .command("revoke <provider>")
    .description("Delete stored credentials")
    .action(async (provider: string) => {
      const res = await fetch(`${agentBaseUrl()}/api/gitops/${provider}/auth`, {
        method: "DELETE",
        headers: authHeaders(),
      });
      console.log(`status=${res.status}`);
    });

  // repos
  cmd
    .command("repos <provider>")
    .description("List repos for the named provider")
    .option("--org <name>", "Org / group / workspace name")
    .option("--limit <n>", "Maximum repos to fetch (default 30)")
    .action(
      async (provider: string, opts: { org?: string; limit?: string }) => {
        const qs = new URLSearchParams();
        if (opts.org) qs.set("org", opts.org);
        if (opts.limit) qs.set("limit", String(opts.limit));
        const suffix = qs.toString() ? `?${qs.toString()}` : "";
        const data = await apiGet<{
          items: Array<{ fqn: string; visibility: string; updatedAt: string }>;
        }>(`/${provider}/repos${suffix}`);
        for (const r of data.items) {
          console.log(`${r.fqn}\t${r.visibility}\t${r.updatedAt}`);
        }
      },
    );

  // runs
  cmd
    .command("runs <provider> <fqn>")
    .description("List recent CI runs for a repo")
    .option("--limit <n>", "Maximum runs to fetch (default 20)")
    .action(async (provider: string, fqn: string, opts: { limit?: string }) => {
      const b64 = Buffer.from(fqn, "utf-8").toString("base64url");
      const suffix = opts.limit ? `?limit=${opts.limit}` : "";
      const data = await apiGet<{
        runs: Array<{
          id: string;
          name: string;
          status: string;
          conclusion?: string;
          branch?: string;
        }>;
      }>(`/${provider}/repos/${b64}/runs${suffix}`);
      for (const r of data.runs) {
        console.log(
          `${r.id}\t${r.status}/${r.conclusion ?? "-"}\t${r.branch ?? "-"}\t${r.name}`,
        );
      }
    });

  // analytics
  cmd
    .command("analytics <provider> <fqn>")
    .description("Show PR + CI pipeline analytics for a repo")
    .option("--days <n>", "Window in days (default 30)")
    .action(async (provider: string, fqn: string, opts: { days?: string }) => {
      const b64 = Buffer.from(fqn, "utf-8").toString("base64url");
      const suffix = opts.days ? `?days=${opts.days}` : "";
      const [pr, ci] = await Promise.all([
        apiGet(`/${provider}/repos/${b64}/pulls/analytics${suffix}`),
        apiGet(`/${provider}/repos/${b64}/pipelines/analytics${suffix}`),
      ]);
      console.log(JSON.stringify({ pulls: pr, pipelines: ci }, null, 2));
    });

  // security
  cmd
    .command("security <provider> <fqn>")
    .description("List security alerts for a repo")
    .action(async (provider: string, fqn: string) => {
      const b64 = Buffer.from(fqn, "utf-8").toString("base64url");
      const data = await apiGet(`/${provider}/repos/${b64}/security/alerts`);
      console.log(JSON.stringify(data, null, 2));
    });
}
