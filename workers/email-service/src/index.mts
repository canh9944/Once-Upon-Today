import { Hono } from "hono";
import PostalMime from "postal-mime";
type Env = {
	DB: D1Database;
	LIMIT: RateLimit;
	ADMIN_API_KEY: string;
	FORWARD_TO: string;
	EMAIL_DOMAIN: string;
	EMAIL_RETENTION_HOURS: string;
	MAILBOX_RETENTION_HOURS: string;
	MAX_EMAIL_SIZE_BYTES: string;
};
const hour = 3600000;
const hex = (bytes: Uint8Array) =>
	Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
async function hash(value: string | ArrayBuffer) {
	return hex(
		new Uint8Array(
			await crypto.subtle.digest(
				"SHA-256",
				typeof value === "string" ? new TextEncoder().encode(value) : value,
			),
		),
	);
}
function equal(a: string, b: string) {
	let diff = a.length ^ b.length;
	for (let i = 0; i < 64; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
	return diff === 0;
}
export function valid(address: string, domain: string) {
	const [local, host, ...rest] = address.split("@");
	return !rest.length && host === domain && /^[a-f0-9]{32}$/.test(local);
}
async function store(message: ForwardableEmailMessage, env: Env) {
	const recipient = message.to.toLowerCase();
	const received = Date.now();
	if (
		!valid(recipient, env.EMAIL_DOMAIN) ||
		!(message.rawSize <= Number(env.MAX_EMAIL_SIZE_BYTES))
	)
		return;
	const box = await env.DB.prepare(
		"SELECT id FROM mailboxes WHERE email_address=? AND status='active' AND expires_at>?",
	)
		.bind(recipient, received)
		.first<{ id: string }>();
	if (!box) return;
	const raw = await new Response(message.raw).arrayBuffer();
	if (raw.byteLength > Number(env.MAX_EMAIL_SIZE_BYTES)) return;
	const mail = await PostalMime.parse(raw);
	const subject = mail.subject ?? "";
	const plain = mail.text ?? "";
	const html = mail.html ?? "";
	const sensitive =
		/verif|authenticat|password|security|one.time|passcode|sign.in|login|\botp\b|\b\d{4,8}\b/i.test(
			[subject, plain, html].join(" "),
		);
	const expiry =
		received +
		Math.min(Number(env.EMAIL_RETENTION_HOURS), sensitive ? 0.25 : Infinity) *
			hour;
	await env.DB.prepare(`INSERT INTO emails
(id,mailbox_id,message_id,sender,recipient,subject,text_body,html_body,received_at,expires_at)
SELECT ?,id,?,?,?,?,?,?,?,min(?,expires_at) FROM mailboxes
WHERE id=? AND status='active' AND expires_at>?
ON CONFLICT(mailbox_id,message_id) DO NOTHING`)
		.bind(
			crypto.randomUUID(),
			mail.messageId || (await hash(raw)),
			message.from,
			recipient,
			subject,
			plain,
			html,
			received,
			expiry,
			box.id,
			Date.now(),
		)
		.run();
}
async function email(message: ForwardableEmailMessage, env: Env) {
	const [forward, stored] = await Promise.allSettled([
		Promise.resolve().then(() => message.forward(env.FORWARD_TO)),
		store(message, env),
	]);
	if (stored.status === "rejected") console.error("Mail storage failed");
	if (forward.status === "rejected") throw new Error("Mail forwarding failed");
}
async function scheduled(_event: ScheduledController, { DB }: Env) {
	const now = Date.now();
	await DB.batch([
		DB.prepare(
			"DELETE FROM emails WHERE id IN (SELECT id FROM emails WHERE expires_at<=? ORDER BY expires_at LIMIT 500)",
		).bind(now),
		DB.prepare(
			"DELETE FROM mailboxes WHERE id IN (SELECT id FROM mailboxes WHERE expires_at<=? AND NOT EXISTS (SELECT 1 FROM emails WHERE mailbox_id=mailboxes.id) LIMIT 100)",
		).bind(now),
	]);
}
const api = new Hono<{
	Bindings: Env;
	Variables: {
		box: {
			id: string;
			email_address: string;
			created_at: number;
			expires_at: number;
			status: string;
		};
	};
}>().basePath("/api/v1");
const missing = { error: "Not found" };
api.use("*", async (c, next) => {
	c.header("Cache-Control", "private, no-store");
	c.header("X-Content-Type-Options", "nosniff");
	c.header(
		"Content-Security-Policy",
		"default-src 'none'; frame-ancestors 'none'",
	);
	c.header("Referrer-Policy", "no-referrer");
	if (c.req.header("Origin")) return c.json({ error: "Forbidden" }, 403);
	if (
		!(
			await c.env.LIMIT.limit({
				key: c.req.header("CF-Connecting-IP") || "local",
			})
		).success
	)
		return c.json({ error: "Rate limited" }, 429);
	await next();
});
api.onError((_, c) => c.json({ error: "Service unavailable" }, 503));
api.notFound((c) => c.json(missing, 404));
api.get("/health", (c) => c.json({ data: { ok: true } }));
api.use("/mailboxes/*", async (c, next) => {
	const token = c.req
		.header("Authorization")
		?.match(/^Bearer ([!-~]{32,256})$/)?.[1];
	if (!token) return c.json({ error: "Unauthorized" }, 401);
	const digest = await hash(token);
	const id = c.req.path.split("/")[4];
	if (!id) {
		if (!c.env.ADMIN_API_KEY || !equal(digest, await hash(c.env.ADMIN_API_KEY)))
			return c.json({ error: "Unauthorized" }, 401);
	} else {
		const row = await c.env.DB.prepare(
			"SELECT * FROM mailboxes WHERE id=? AND expires_at>? AND status='active'",
		)
			.bind(id, Date.now())
			.first<typeof c.var.box & { access_token_hash: string }>();
		if (!row || !equal(digest, row.access_token_hash))
			return c.json(missing, 404);
		const { access_token_hash, ...box } = row;
		c.set("box", box);
	}
	await next();
});
api.post("/mailboxes", async (c) => {
	const max = Number(c.env.MAILBOX_RETENTION_HOURS);
	const ttl = Number(c.req.query("hours") ?? max);
	if (
		!Number.isInteger(ttl) ||
		ttl < 1 ||
		ttl > max ||
		Object.keys(c.req.query()).some((k) => k !== "hours")
	)
		return c.json({ error: "Invalid retention" }, 400);
	const id = crypto.randomUUID();
	const address = `${hex(crypto.getRandomValues(new Uint8Array(16)))}@${c.env.EMAIL_DOMAIN}`;
	const token = hex(crypto.getRandomValues(new Uint8Array(32)));
	const now = Date.now();
	const expires = now + ttl * hour;
	await c.env.DB.prepare(
		"INSERT INTO mailboxes(id,email_address,access_token_hash,created_at,expires_at) VALUES(?,?,?,?,?)",
	)
		.bind(id, address, await hash(token), now, expires)
		.run();
	return c.json(
		{
			data: {
				id,
				email_address: address,
				access_token: token,
				expires_at: expires,
			},
		},
		201,
	);
});
const path = "/mailboxes/:id";
api.get(path, (c) => c.json({ data: c.var.box }));
api.delete(path, async (c) => {
	await c.env.DB.prepare("DELETE FROM mailboxes WHERE id=?")
		.bind(c.var.box.id)
		.run();
	return c.json({ data: { deleted: true } });
});
const messages = `${path}/messages`;
api.get(`${messages}/:messageId?`, async (c) => {
	const id = c.req.param("messageId");
	const q = c.req.query();
	const limit = Number(q.limit ?? 20),
		offset = Number(q.offset ?? 0);
	const since = Number(q.since ?? 0),
		until = Number(q.until ?? Number.MAX_SAFE_INTEGER);
	if (
		Object.keys(q).some(
			(k) =>
				!["limit", "offset", "since", "until", "sender", "subject"].includes(k),
		) ||
		![limit, offset, since, until].every(
			(n) => Number.isSafeInteger(n) && n >= 0,
		) ||
		limit < 1 ||
		limit > 50 ||
		offset > 10000 ||
		since >= until ||
		(q.sender?.length ?? 0) > 320 ||
		(q.subject?.length ?? 0) > 256
	)
		return c.json({ error: "Invalid filters" }, 400);
	const detail = id && id !== "latest";
	const columns = id
		? "*"
		: "id,message_id,sender,recipient,subject,received_at,expires_at";
	const { results } =
		await c.env.DB.prepare(`SELECT ${columns} FROM emails WHERE mailbox_id=? AND expires_at>? AND received_at>=? AND received_at<?
AND instr(lower(sender),lower(?)) AND instr(lower(subject),lower(?))
AND (?='' OR id=?) ORDER BY received_at DESC,id DESC LIMIT ? OFFSET ?`)
			.bind(
				c.var.box.id,
				Date.now(),
				since,
				until,
				q.sender ?? "",
				q.subject ?? "",
				detail ? id : "",
				id ?? "",
				id ? 1 : limit,
				id ? 0 : offset,
			)
			.all();
	if (id && !results.length) return c.json(missing, 404);
	return c.json({ data: id ? results[0] : results });
});
api.delete(`${messages}/:messageId`, async (c) => {
	const result = await c.env.DB.prepare(
		"DELETE FROM emails WHERE mailbox_id=? AND id=? AND expires_at>?",
	)
		.bind(c.var.box.id, c.req.param("messageId"), Date.now())
		.run();
	return result.meta.changes
		? c.json({ data: { deleted: true } })
		: c.json(missing, 404);
});
export default { fetch: api.fetch, email, scheduled };
