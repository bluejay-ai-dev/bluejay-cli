// Browser login: the same OAuth 2.1 flow MCP clients use against /mcp (discovery, dynamic client
// registration, PKCE, loopback redirect), so the CLI gets a user token without pasting a key.
import crypto from "node:crypto";
import http from "node:http";
import { spawn } from "node:child_process";

export type OAuth = { access_token: string; refresh_token?: string; expires_at: number; client_id: string; token_endpoint: string };

const b64url = (b: Buffer) => b.toString("base64url");
const getJson = async (u: string) => {
  const r = await fetch(u, { redirect: "error" });
  if (!r.ok) throw new Error(`${u}: HTTP ${r.status}`);
  return r.json();
};

async function token(endpoint: string, form: Record<string, string>, client_id: string): Promise<OAuth> {
  const r = await fetch(endpoint, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded", Accept: "application/json" },
    body: new URLSearchParams(form),
    redirect: "error",
  });
  const j = await r.json().catch(() => ({}));
  if (!r.ok || !j.access_token) throw new Error(`Token request failed (HTTP ${r.status}): ${j.error_description ?? j.error ?? ""}`);
  return { access_token: j.access_token, refresh_token: j.refresh_token ?? form.refresh_token, expires_at: Date.now() + (j.expires_in ?? 3600) * 1000, client_id, token_endpoint: endpoint };
}

export const refresh = (o: OAuth) =>
  token(o.token_endpoint, { grant_type: "refresh_token", refresh_token: o.refresh_token ?? "", client_id: o.client_id }, o.client_id);

export async function browserLogin(mcpUrl: string): Promise<OAuth> {
  const resource = new URL(mcpUrl);
  const prm = await getJson(`${resource.origin}/.well-known/oauth-protected-resource${resource.pathname}`);
  const as = await getJson(`${prm.authorization_servers[0].replace(/\/$/, "")}/.well-known/oauth-authorization-server`);

  const server = http.createServer();
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const redirect_uri = `http://127.0.0.1:${(server.address() as { port: number }).port}/callback`;
  try {
    const reg = await fetch(as.registration_endpoint, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ client_name: "Bluejay CLI", redirect_uris: [redirect_uri], grant_types: ["authorization_code", "refresh_token"], response_types: ["code"], token_endpoint_auth_method: "none" }),
      redirect: "error",
    });
    const { client_id } = await reg.json();
    if (!reg.ok || !client_id) throw new Error(`Client registration failed (HTTP ${reg.status})`);

    const verifier = b64url(crypto.randomBytes(32));
    const state = b64url(crypto.randomBytes(16));
    const url = new URL(as.authorization_endpoint);
    Object.entries({ response_type: "code", client_id, redirect_uri, state, code_challenge: b64url(crypto.createHash("sha256").update(verifier).digest()), code_challenge_method: "S256", resource: prm.resource ?? mcpUrl })
      .forEach(([k, v]) => url.searchParams.set(k, v));

    const code = new Promise<string>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("Timed out waiting for the browser (5 min).")), 300_000);
      server.on("request", (req, res) => {
        const q = new URL(req.url ?? "/", redirect_uri).searchParams;
        if (!req.url?.startsWith("/callback")) return void res.writeHead(404).end();
        const ok = q.get("state") === state && q.get("code");
        res.writeHead(ok ? 200 : 400, { "Content-Type": "text/html" }).end(ok ? "<p>Logged in to Bluejay. You can close this tab.</p>" : "<p>Login failed. Return to the terminal.</p>");
        clearTimeout(timer);
        ok ? resolve(q.get("code")!) : reject(new Error(q.get("error_description") ?? q.get("error") ?? "State mismatch, login aborted."));
      });
    });

    process.stderr.write(`Opening your browser to log in. If it does not open, visit:\n\n  ${url}\n\n`);
    const opener = process.platform === "darwin" ? "open" : process.platform === "win32" ? "explorer" : "xdg-open";
    spawn(opener, [url.toString()], { stdio: "ignore", detached: true }).on("error", () => {}).unref();

    return await token(as.token_endpoint, { grant_type: "authorization_code", code: await code, redirect_uri, client_id, code_verifier: verifier }, client_id);
  } finally {
    server.close();
  }
}
