import test from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { readFileSync } from "node:fs";
import worker, { valid } from "../src/index.mts";
const db = new DatabaseSync(":memory:");
db.exec(readFileSync("migrations/0001_mail.sql", "utf8"));
const DB = {
	prepare(sql) {
		const stmt = db.prepare(sql);
		return {
			bind(...values) {
				return {
					first: () => stmt.get(...values),
					all: () => ({ results: stmt.all(...values) }),
					run: () => ({ meta: stmt.run(...values) }),
				};
			},
		};
	},
	batch: (items) => items.map((i) => i.run()),
};
const admin = "a".repeat(64);
const env = {
	DB,
	LIMIT: { limit: () => ({ success: true }) },
	ADMIN_API_KEY: admin,
	FORWARD_TO: "test@example.invalid",
	EMAIL_DOMAIN: "example.invalid",
	MAX_EMAIL_SIZE_BYTES: "1048576",
	EMAIL_RETENTION_HOURS: "24",
	MAILBOX_RETENTION_HOURS: "24",
};
async function call(path, token, method = "GET", status = 200) {
	const res = await worker.fetch(
		new Request(`https://local/api/v1/mailboxes${path}`, {
			method,
			headers: { Authorization: `Bearer ${token}` },
		}),
		env,
	);
	const json = await res.json();
	assert.equal(res.status, status, JSON.stringify(json));
	assert.match(res.headers.get("cache-control"), /no-store/);
	return json.data;
}
test("private mail lifecycle", async (t) => {
	await call("", "b".repeat(64), "POST", 401);
	await call("?hours=25", admin, "POST", 400);
	const a = await call("", admin, "POST", 201);
	const b = await call("", admin, "POST", 201);
	const path = `/${a.id}`;
	const token = a.access_token;
	const inbox = `${path}/messages`;
	await t.test("address and authorization", async () => {
		assert(valid(a.email_address, env.EMAIL_DOMAIN));
		assert(!valid(`${a.email_address}.evil`, env.EMAIL_DOMAIN));
		assert(!valid("bad@example.invalid", env.EMAIL_DOMAIN));
		assert.equal((await call(path, token)).access_token_hash, undefined);
		await call(path, b.access_token, "GET", 404);
		await call(path, "bad", "GET", 401);
		await call(path, admin, "GET", 404);
	});
	let forwarded = 0;
	const message = () => ({
		to: a.email_address,
		from: "sender@example.invalid",
		rawSize: 200,
		raw: new Response(
			"To: other@example.invalid\r\nSubject: Verification\r\nMessage-ID: <one@example.invalid>\r\nContent-Type: text/plain\r\n\r\nSynthetic 123456",
		).body,
		forward: async (dest) => {
			assert.equal(dest, env.FORWARD_TO);
			forwarded++;
		},
	});
	await t.test("forwarding and storage fail independently", async () => {
		await worker.email(message(), { ...env, DB: null });
		assert.equal(forwarded, 1);
		await assert.rejects(
			worker.email(
				{
					...message(),
					forward: async () => {
						throw Error();
					},
				},
				env,
			),
			/forwarding/,
		);
		assert.equal((await call(inbox, token)).length, 1);
	});
	await t.test("MIME, duplicate, filtering, isolation", async () => {
		await worker.email(message(), env);
		assert.equal((await call(inbox, token)).length, 1);
		assert.deepEqual(await call(`${inbox}?offset=1`, token), []);
		assert.deepEqual(await call(`${inbox}?subject=wrong`, token), []);
		const mail = await call(`${inbox}/latest?sender=sender`, token);
		assert.equal(mail.recipient, a.email_address);
		assert.match(mail.text_body, /123456/);
		assert.equal(mail.expires_at - mail.received_at, 900000);
		assert.equal(
			(await call(`${inbox}/${mail.id}`, token)).subject,
			"Verification",
		);
		const foreign = `/${b.id}/messages/${mail.id}`;
		await call(foreign, b.access_token, "GET", 404);
		await call(foreign, b.access_token, "DELETE", 404);
	});
	await t.test("expiry and cleanup", async () => {
		db.exec("UPDATE emails SET expires_at=0");
		await call(`${inbox}/latest`, token, "GET", 404);
		db.exec("UPDATE mailboxes SET expires_at=0");
		await call(path, token, "GET", 404);
		await worker.scheduled({}, env);
		for (const table of ["emails", "mailboxes"])
			assert.equal(db.prepare(`SELECT count(*) n FROM ${table}`).get().n, 0);
	});
});
