// Runs the real setup script and server against a temporary local database.
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import bcrypt from "bcryptjs";
import { createClient } from "@libsql/client";

const backend = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const dir = mkdtempSync(path.join(tmpdir(), "inventory-test-"));
after(() => rmSync(dir, { recursive: true, force: true }));

const OWNER = { OWNER_EMAIL: "Boss@test.invalid", OWNER_PASSWORD: "a-long-test-password" };
const NO_OWNER = { OWNER_EMAIL: "", OWNER_PASSWORD: "" };
const dbUrl = (name) => `file:${path.join(dir, name)}.db`;

function run(script, env) {
  const child = spawn(process.execPath, [script], { cwd: backend, env: { ...process.env, TURSO_AUTH_TOKEN: "", ...env } });
  child.output = "";
  child.stdout.on("data", (d) => (child.output += d));
  child.stderr.on("data", (d) => (child.output += d));
  return child;
}

async function init(name, env) {
  const child = run("db/init.js", { TURSO_DATABASE_URL: dbUrl(name), ...env });
  const code = await new Promise((resolve) => child.on("close", resolve));
  assert.equal(code, 0, child.output);
  return child.output;
}

async function withServer(name, port, env, fn) {
  const child = run("server.js", { TURSO_DATABASE_URL: dbUrl(name), PORT: String(port), JWT_SECRET: "test", ...env });
  try {
    for (let i = 0; !child.output.includes("Server running"); i++) {
      assert.ok(i < 100 && child.exitCode === null, child.output);
      await new Promise((r) => setTimeout(r, 100));
    }
    await fn(async (route, body) => {
      const res = await fetch(`http://127.0.0.1:${port}/api/auth/${route}`, {
        method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body),
      });
      return { status: res.status, body: await res.json() };
    });
  } finally {
    child.kill("SIGKILL");
  }
}

const staff = (n, extra) => ({ username: `staff${n}`, email: `staff${n}@test.invalid`, password: "secret1", ...extra });
const defaultLogin = { email: "admin@example.com", password: "admin123" };

test("setup on a new database creates the owner from the environment", async () => {
  await init("fresh", OWNER);
  await withServer("fresh", 39611, { STAFF_INVITE_CODE: "shop-code" }, async (post) => {
    const owner = await post("login", { email: "boss@test.invalid", password: OWNER.OWNER_PASSWORD });
    assert.equal(owner.status, 200);
    assert.equal(owner.body.user.role, "owner");
    assert.equal((await post("login", defaultLogin)).status, 401);

    assert.equal((await post("register", staff(1))).status, 403);
    assert.equal((await post("register", staff(1, { invite_code: "wrong" }))).status, 403);
    const joined = await post("register", staff(1, { invite_code: "shop-code", role: "owner" }));
    assert.equal(joined.status, 201);
    assert.equal(joined.body.user.role, "staff");
  });
});

test("setup without owner details creates no account, and registration is closed", async () => {
  assert.match(await init("empty", NO_OWNER), /No owner account exists/);
  await withServer("empty", 39612, { STAFF_INVITE_CODE: "" }, async (post) => {
    assert.equal((await post("login", defaultLogin)).status, 401);
    assert.equal((await post("register", staff(2, { invite_code: "" }))).status, 403);
  });
});

test("an existing default login is reported, then replaced; other users are kept", async () => {
  await init("legacy", NO_OWNER);
  const db = createClient({ url: dbUrl("legacy") });
  await db.execute({ sql: "INSERT INTO users (username, email, password, role) VALUES ('admin', 'admin@example.com', ?, 'owner'), ('kofi', 'kofi@test.invalid', 'x', 'staff')", args: [await bcrypt.hash("admin123", 4)] });

  assert.match(await init("legacy", NO_OWNER), /still works/);
  assert.match(await init("legacy", OWNER), /login replaced/);

  const { rows } = await db.execute("SELECT id, email, password FROM users ORDER BY id");
  db.close();
  assert.deepEqual(rows.map((r) => r.email), ["boss@test.invalid", "kofi@test.invalid"]);
  assert.ok(await bcrypt.compare(OWNER.OWNER_PASSWORD, rows[0].password));
});
