import { expect, test } from "bun:test";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openAiSseToAnthropicSse } from "../src/adapters/anthropic-translate";
import { openAiSseToResponsesSse } from "../src/adapters/responses-translate";
import { createDashboardApp } from "../src/dashboard/server";
import { createSecretFile, removeSecretFile, verifyWindowsAcl } from "../src/utils/secret-file-acl";

const fixture = (name: string) => Bun.file(join(import.meta.dir, "fixtures", `golden-${name}.sse`)).text();
for (const [name, translate, model, count] of [
  ["messages-anthropic", openAiSseToAnthropicSse, "claude", 17],
  ["responses-openai", openAiSseToResponsesSse, "rora-fast", 15],
] as const) {
  test(`${name}: exact LF/CRLF deltas, split CR, microchunks and EOF`, async () => {
    const lf = await fixture("chat-openai");
    const golden = await fixture(name);
    const crlf = lf.replaceAll("\n", "\r\n");
    const last = crlf.slice(0, crlf.indexOf("data: [DONE]")).trimEnd();
    for (const [input, size] of [[lf, lf.length], [crlf, crlf.length], [crlf, crlf.indexOf("\r") + 1],
      [crlf, 1], [crlf, 2], [crlf, 3], [last, 1], [last + "\r", 2]] as const) {
      const bytes = new TextEncoder().encode(input);
      const stream = new ReadableStream<Uint8Array>({ start(controller) {
        for (let i = 0; i < bytes.length; i += size) controller.enqueue(bytes.subarray(i, i + size));
        controller.close();
      } });
      const text = await new Response(translate(stream, model)).text();
      expect(text.split("event: ").length - 1).toBe(count);
      expect(text.replace(/msg_[0-9]+/g, "msg_FIXTURE").replace(/resp_[0-9a-f-]+/g, "resp_FIXTURE")
        .replace(/fc_[0-9a-f-]+/g, "fc_FIXTURE")).toBe(golden);
    }
  });
}

test("SSE: reject oversized frames and cancel upstream", async () => {
  for (const translate of [openAiSseToAnthropicSse, openAiSseToResponsesSse]) {
    let cancelled = false;
    const source = new ReadableStream<Uint8Array>({
      start(controller) { controller.enqueue(new Uint8Array(64 * 1024 + 1).fill(65)); },
      cancel() { cancelled = true; },
    });
    await expect(new Response(translate(source, "probe")).text()).rejects.toThrow("64 KiB");
    expect(cancelled).toBe(true);
  }
});

async function isolated(check: (dir: string) => Promise<void>) {
  const dir = mkdtempSync(join(tmpdir(), "dfix-"));
  const keys = ["USERNAME", "USER"];
  const saved = keys.map(k => process.env[k]);
  try {
    for (const k of keys) delete process.env[k];
    await check(dir);
  } finally {
    keys.forEach((k, i) => {
      const value = saved[i];
      if (value === undefined) delete process.env[k];
      else process.env[k] = value;
    });
    rmSync(dir, { recursive: true, force: true });
  }
}

test("ACL: create, verify and unlink without USERNAME or USER", () => isolated(async dir => {
  const { path } = createSecretFile(dir, "probe", "synthetic");
  if (process.platform === "win32") expect(verifyWindowsAcl(path)).toBe(true);
  removeSecretFile(path);
  expect(existsSync(path)).toBe(false);
}));

test("ACL: invalid identity fails before file creation and ACL lookup", () => isolated(async dir => {
  const path = join(dir, "probe");
  if (process.platform === "win32") {
    const options = { env: { USERNAME: "dfix-not-the-current-user" } };
    expect(() => createSecretFile(dir, "probe", "synthetic", options)).toThrow("identity");
    expect(existsSync(path)).toBe(false);
  }
  for (const bad of ["", "  ", "*", "a?", 'a"', "a\r", "a\n", "a\x00", "a\t"]) {
    const options = { env: {}, resolveIdentity: () => bad };
    expect(() => createSecretFile(dir, "probe", "synthetic", options)).toThrow("identity");
    expect(existsSync(path)).toBe(false);
    expect(() => verifyWindowsAcl(path, options)).toThrow("identity");
  }
}));

test("dashboard: bootstrap login deletes file without USERNAME or USER", () => isolated(async dir => {
  const app = createDashboardApp({ gatewayUrl: "http://127.0.0.1:1", stateDir: dir });
  const server = await app.start(0);
  try {
    const { path, token } = app.bootstrap!;
    expect(existsSync(path)).toBe(true);
    const response = await fetch(`http://127.0.0.1:${server.port}/api/auth/login`, {
      method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ token }),
    });
    expect(response.status).toBe(200);
    expect(existsSync(path)).toBe(false);
  } finally {
    await server.close();
  }
}));

test("ACL: cold Bun child creates, verifies and deletes without USERNAME or USER", () => isolated(async dir => {
  const env: Record<string, string> = {};
  for (const key of ["SystemRoot", "WINDIR", "SystemDrive", "PATH", "TEMP", "TMP"]) {
    const value = process.env[key];
    if (value) env[key] = value;
  }
  const child = Bun.spawnSync([process.execPath, "--no-env-file", "-e", `
    import { existsSync, statSync } from "node:fs";
    import { createSecretFile, verifyWindowsAcl, removeSecretFile } from "./src/utils/secret-file-acl";
    if (process.env.USERNAME !== undefined || process.env.USER !== undefined) throw Error("unexpected identity");
    const { path } = createSecretFile(${JSON.stringify(dir)}, "cold", "synthetic");
    try {
      if (process.platform === "win32" ? !verifyWindowsAcl(path) : (statSync(path).mode & 0o777) !== 0o600)
        throw Error("incorrect permissions");
    } finally {
      removeSecretFile(path);
    }
    if (existsSync(path)) throw Error("cleanup failed");
    console.log("verified");
  `], { cwd: join(import.meta.dir, ".."), env, stdout: "pipe", stderr: "pipe" });
  expect(child.stderr.toString()).not.toContain("EPERM");
  expect(child.exitCode).toBe(0);
  expect(child.stdout.toString().trim()).toBe("verified");
  expect(existsSync(join(dir, "cold"))).toBe(false);
}));

test("ACL: UNKNOWN and malformed principals fail before creation or ACL lookup", () => isolated(async dir => {
  const path = join(dir, "probe");
  for (const bad of ["UNKNOWN", "unknown", "HOST\\UNKNOWN", "", "  ", "UNKNOWN\\user", "a\\b\\c",
    "\\user", "host\\", "a:b", "a;b", "a,b", "a=b", "a/b", "a\nb", "a?", "a*", 'a"']) {
    const options = { env: { USERNAME: bad, USER: bad }, resolveIdentity: () => bad, whoami: () => bad };
    expect(() => verifyWindowsAcl(path, { env: {}, resolveIdentity: () => bad })).toThrow("identity");
    expect(() => createSecretFile(dir, "probe", "synthetic", options)).toThrow("identity");
    expect(existsSync(path)).toBe(false);
    expect(() => verifyWindowsAcl(path, options)).toThrow("identity");
  }
}));

test("ACL: reject cross-domain and partial account matches before grant", () => isolated(async dir => {
  for (const USERNAME of ["OTHER\\alice", "alice", "ice"]) {
    const whoami = () => USERNAME === "alice" ? "HOST\\alice2" : "HOST\\alice";
    const options = { env: { USERNAME }, resolveIdentity: () => "UNKNOWN", whoami };
    expect(() => createSecretFile(dir, "probe", "synthetic", options)).toThrow("identity mismatch");
    expect(existsSync(join(dir, "probe"))).toBe(false);
  }
}));

test("SSE: oversize frame after the first valid frame is rejected and upstream cancelled", async () => {
  for (const translate of [openAiSseToAnthropicSse, openAiSseToResponsesSse]) {
    let cancelled = false;
    const source = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new TextEncoder().encode("data: {\"ok\":true}\n\n"));
        controller.enqueue(new Uint8Array(64 * 1024 + 1).fill(65));
      },
      cancel() { cancelled = true; },
    });
    await expect(new Response(translate(source, "probe")).text()).rejects.toThrow("64 KiB");
    expect(cancelled).toBe(true);
  }
});

test("both bridges enforce configured event bytes across split CRLF and parallel tools", async () => {
  for (const translate of [openAiSseToAnthropicSse, openAiSseToResponsesSse]) {
    for (const n of [262143, 262144, 262145]) {
      const make = (pad: string) => "data: " + JSON.stringify({ choices: [{ delta: { tool_calls:
        [0, 1].map(index => ({ index, id: `tool_${index}`, function: { name: "run", arguments: JSON.stringify({ text: index ? "é" : pad }) } })) } }] });
      const event = make("a".repeat(n - Buffer.byteLength(make(""))));
      expect(Buffer.byteLength(event)).toBe(n);
      const bytes = new TextEncoder().encode(event + "\r\n\r\ndata: [DONE]\n\n");
      let i = 0;
      const source = new ReadableStream<Uint8Array>({ pull(c) {
        if (i === bytes.length) return c.close();
        const end = i < n ? Math.min(n, i + 1021) : i + 1;
        c.enqueue(bytes.subarray(i, end)); i = end;
      }});
      const text = new Response(translate(source, "probe", 262144)).text();
      if (n > 262144) await expect(text).rejects.toThrow("256 KiB");
      else { const result = await text; expect(result).toContain("tool_0"); expect(result).toContain("tool_1"); }
    }
  }
});

test("partial arguments never complete on EOF or DONE", async () => {
  for (const translate of [openAiSseToAnthropicSse, openAiSseToResponsesSse]) {
    for (const tail of ["", "data: [DONE]\n\n"]) {
      const event = { choices: [{ delta: { tool_calls: [{ index: 0, id: "x", function: { name: "run", arguments: "{" } }] } }] };
      const source = new Response(`data: ${JSON.stringify(event)}\n\n${tail}`).body!;
      await expect(new Response(translate(source, "probe")).text()).rejects.toThrow("incomplete_tool_stream");
    }
  }
});
