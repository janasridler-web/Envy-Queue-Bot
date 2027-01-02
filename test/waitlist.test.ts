// Runs the real handlers against a stand-in for Discord, with a temporary database and a clock we control.
// It starts from a database made by the previous version, so the migration is tested too.
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { mock, test } from "node:test";

const repo = process.cwd();
const dir = fs.mkdtempSync(path.join(os.tmpdir(), "queue-bot-test-"));
fs.mkdirSync(path.join(dir, "data"));
process.chdir(dir); // the bot opens data/main.sqlite relative to here, so real data is never touched
process.env.DEFAULT_COLOR = "Indigo";

const { default: Database } = await import("better-sqlite3");
const old = new Database("data/main.sqlite");
const migration = (name: string) => fs.readFileSync(path.join(repo, "data/migrations", name), "utf8").split("--> statement-breakpoint");
const files = fs.readdirSync(path.join(repo, "data/migrations")).filter(name => name.endsWith(".sql")).sort();
migration(files[0]).forEach(sql => old.exec(sql));
const G = "900";
old.exec(`INSERT INTO guild(guild_id, joinTime, last_updated_time) VALUES('${G}', 1, 1);
	INSERT INTO queue(guild_id, name) VALUES('${G}', 'Duskmanders'), ('${G}', 'Echopus');
	INSERT INTO member(guild_id, queue_id, user_id, position_time, join_time) VALUES('${G}', 1, '777', 5, 5);`);
files.slice(1).forEach(name => migration(name).forEach(sql => old.exec(sql)));
assert.equal((old.prepare("SELECT COUNT(*) AS n FROM member").get() as any).n, 1, "existing members survive the migration");
old.exec("DELETE FROM member");
old.close();

mock.timers.enable({ apis: ["Date"], now: 1_800_000_000_000 });
const { Role } = await import("discord.js");
const { CLIENT } = await import("../src/client/client.ts");
const { ClientHandler } = await import("../src/handlers/client.handler.ts");
const { ApplicationUtils } = await import("../src/utils/application.utils.ts");
const { COMMANDS } = await import("../src/commands/commands.loader.ts");
const { Store } = await import("../src/db/store.ts");
const { db } = await import("../src/db/db.ts");
const schema = await import("../src/db/schema.ts");
const { DisplayUtils } = await import("../src/utils/display.utils.ts");
const { ScheduleUtils } = await import("../src/utils/schedule.utils.ts");
const { PriorityUtils } = await import("../src/utils/priority.utils.ts");
const { DurationUtils } = await import("../src/utils/duration.utils.ts");
const { AwayDateUtils } = await import("../src/utils/away-date.utils.ts");
const { WaitlistUtils } = await import("../src/utils/waitlist.utils.ts");
const { CallNextUtils } = await import("../src/utils/call-next.utils.ts");
const { HoldUtils } = await import("../src/utils/hold.utils.ts");

const json = (value: any) => JSON.parse(JSON.stringify(value));
/** Like json, and refuses what Discord would refuse. */
const check = (value: any) => {
	const message = json(value);
	if (message.content?.length > 2000) throw new Error("Invalid Form Body: content");
	for (const { title, description, fields = [], footer } of message.embeds ?? []) {
		const bad = fields.find((field: any) => !field.name?.trim() || !field.value?.trim() || field.name.length > 256 || field.value.length > 1024);
		if (bad) throw new Error(`Invalid Form Body: field ${JSON.stringify(bad)}`);
		const length = [title, description, footer?.text, ...fields.flatMap((field: any) => [field.name, field.value])].join("").length;
		if (fields.length > 25 || title?.length > 256 || description?.length > 4096 || length > 6000) throw new Error("Invalid Form Body: embed");
	}
	return message;
};
const settle = (ms = 30) => new Promise(resolve => setTimeout(resolve, ms));
let nextId = 5000;
const state = { dmsBlocked: false, privateFails: false, admins: new Set(["1"]), cannotSeeChecks: new Set<string>(), roles: new Set<string>(), cannotPing: false, gone: new Set<string>() };
const privates: any[] = [];

function makeChannel(id: string) {
	const msgs = new Map<string, any>();
	const wrap = (m: any) => ({ ...m, channelId: id, channel, edit: async (p: any) => { Object.assign(msgs.get(m.id), check(p)); }, delete: async () => { msgs.delete(m.id); } });
	const channel: any = {
		id, msgs, guild: null, type: 0, name: `channel-${id}`, permissionsFor: () => ({ has: () => !state.cannotPing }), isSendable: () => true,
		send: async (p: any) => { const m = { id: String(++nextId), ...(typeof p === "string" ? { content: p } : check(p)) }; msgs.set(m.id, m); return wrap(m); },
		messages: {
			fetch: async (mid: string) => { if (!msgs.has(mid)) throw new Error("404"); return wrap(msgs.get(mid)); },
			edit: async (mid: string, p: any) => Object.assign(msgs.get(mid), check(p)),
			delete: async (mid: string) => { if (!msgs.delete(mid)) throw new Error("404"); },
		},
	};
	return channel;
}
const main = makeChannel("51");
const checks = makeChannel("52");
checks.permissionsFor = (m: any) => ({ has: () => !state.cannotSeeChecks.has(m.id) });
const log = makeChannel("53");
const channels: any = { 51: main, 52: checks, 53: log };
const dms = new Map<string, any>();
const dm = (u: string) => { if (!dms.has(u)) dms.set(u, makeChannel(`dm${u}`)); return dms.get(u); };
const members = new Map<string, any>();
const member = (u: string) => {
	if (!members.has(u)) {
		const user = { id: u, username: `user_${u}`, bot: false };
		members.set(u, {
			id: u, user, displayName: `Name${u}`, voice: {}, roles: { cache: new Map() },
			permissions: { has: () => state.admins.has(u) },
			createDM: async () => dm(u),
			send: async (p: any) => { if (state.dmsBlocked) throw new Error("Cannot send messages to this user"); return dm(u).send(p); },
		});
	}
	return members.get(u);
};
const VIP = "700000000000000001";
const role = (id: string, name: string) => Object.defineProperties(Object.create(Role.prototype), { id: { value: id }, name: { value: name }, managed: { value: false } });
/** Discord's side of applications to join. It pages through approved ones by when they were reviewed. */
const applications = { all: [] as any[], error: null as any, calls: 0 };
const getRequests = async (path: string, { query }: any) => {
	applications.calls++;
	assert.equal(path, `/guilds/${G}/requests`);
	if (applications.error) throw applications.error;
	const status = query.get("status"), before = query.get("before"), limit = Number(query.get("limit"));
	const time = (request: any) => new Date(request.reviewed_at ?? request.created_at).getTime();
	const found = applications.all.filter(request => request.application_status === status && (!before || BigInt(time(request)) < (BigInt(before) >> 22n) + 1_420_070_400_000n));
	return { guild_join_requests: found.sort((a, b) => time(b) - time(a)).slice(0, limit) };
};
const guild: any = {
	client: { rest: { get: getRequests } },
	id: G, name: "Envy",
	channels: { cache: new Map([...Object.entries(channels), ["61", { id: "61", type: 2, name: "Party 1" }]]), fetch: async (id: string) => channels[id] ?? null },
	members: {
		fetch: async (u: any) => {
			const id = u.user ?? u;
			if (state.gone.has(id)) throw Object.assign(new Error("Unknown Member"), { status: 404 });
			return member(id);
		}, fetchMe: async () => member("0"),
		search: async ({ query }: any) => new Map([...members].filter(([, m]) => m.user.username.startsWith(query) || m.displayName.startsWith(query))),
	},
	roles: { cache: new Map([[G, { id: G, name: "@everyone" }], ["70", role("70", "Hold helpers")], [VIP, role(VIP, "Elite")]]), fetch: async (id: string) => state.roles.has(id) ? { id } : null },
};
for (const channel of [main, checks, log]) channel.guild = guild;
(CLIENT.guilds as any).fetch = async () => guild;
CLIENT.guilds.cache.set(G, guild);

function interaction(u: string, kind: string, extra: any) {
	const i: any = {
		type: 3, user: member(u).user, member: member(u), guild, guildId: G, channel: main, channelId: "51", out: [], replied: false, deferred: false, ...extra,
	};
	for (const k of ["isChatInputCommand", "isAutocomplete", "isButton", "isModalSubmit", "isUserSelectMenu"]) i[k] = () => k === kind;
	const push = (p: any) => { const m = typeof p === "string" ? { content: p } : check(p); i.out.push(m); return { ...m, id: String(++nextId), channel: main, fetch: async () => ({ ...m, channel: main }) }; };
	i.reply = async (p: any) => { i.replied = true; return push(p); };
	i.editReply = async (p: any) => { i.replied = true; return push(p); };
	i.followUp = async (p: any) => {
		if (state.privateFails) throw new Error("Invalid Webhook Token");
		const m: any = push(p);
		privates.push({ to: u, id: `p${++nextId}`, private: true, ...json(p) });
		return m;
	};
	i.update = async (p: any) => { i.updated = true; return push(p); };
	i.deferReply = async () => { i.deferred = true; };
	i.deleteReply = async () => { i.deletedReply = true; };
	i.showModal = async (m: any) => { i.modal = json(m); };
	i.text = () => i.out.at(-1)?.content ?? JSON.stringify(i.out.at(-1));
	return i;
}
const handle = async (i: any) => { await ClientHandler.handleInteraction(i); await settle(); return i; };
const display = (queueId: number) => [...new Store(guild).dbDisplays().values()].find(d => d.queueId === BigInt(queueId));
const board = (queueId: number) => main.msgs.get(display(queueId).lastMessageId);
const boardText = (queueId: number) => JSON.stringify(board(queueId).embeds);
const boardButtons = (queueId: number) => board(queueId).components.map((r: any) => r.components.map((b: any) => b.label));
const press = (u: string, id: string, found?: any) => handle(interaction(u, "isButton", {
	customId: id, message: { id: found?.id, content: found?.content, flags: { has: () => Boolean(found?.private) }, delete: async () => { main.msgs.delete(found?.id); } },
}));
const onBoard = (u: string, id: string, queueId = 1) => press(u, id, { id: display(queueId).lastMessageId });
const call = (u: string, queueId = 1, channel = "ch-20") => handle(interaction(u, "isModalSubmit", { customId: `call-next:${queueId}`, fields: { getTextInputValue: () => channel } }));
const slash = (u: string, commandName: string, sub: string, opts: any = {}) => {
	const g = (k: string) => opts[k] ?? null;
	return handle(interaction(u, "isChatInputCommand", { commandName, options: { _subcommand: sub, getString: g, getInteger: g, getUser: g, getBoolean: g, getChannel: g, getRole: g } }));
};
const find = (where: any, id: string) => {
	for (const m of [...(where?.msgs?.values() ?? where)].reverse()) {
		for (const r of m.components ?? []) for (const b of r.components) if (b.custom_id?.startsWith(id)) return { ...m, customId: b.custom_id };
	}
};
const waiting = (queueId: number) => [...new Store(guild).dbMembers().filter(m => m.queueId === BigInt(queueId)).values()].map(m => m.userId);
const join = async (u: string, queueId = 1) => { mock.timers.tick(1000); await onBoard(u, "join", queueId); };
const minutes = async (n: number) => { mock.timers.tick(n * 60_000); await WaitlistUtils.tick(); await settle(); };
const redraw = () => settle(1700); // displays are updated at most every 1.5 seconds

const getPage = async (session: string, path: string): Promise<any> => (await fetch(`${SITE}/api/${path}`, { headers: { cookie: session ?? "" } })).json();
const getLog = async (session: string, filters = ""): Promise<any[]> => (await getPage(session, `log?${filters}`)).entries;

test.beforeEach(async () => {
	for (const table of [schema.BLACKLIST_REMOVED_TABLE, schema.ACTIVE_CALL_TABLE, schema.ACCEPTED_CALL_TABLE, schema.READY_CHECK_TABLE, schema.HOLD_TABLE, schema.HOLD_REQUEST_TABLE, schema.MEMBER_TABLE, schema.ARCHIVED_MEMBER_TABLE, schema.DISPLAY_TABLE, schema.MISSED_TABLE, schema.SCHEDULE_TABLE, schema.PRIORITIZED_TABLE, schema.AWAY_TABLE, schema.CALL_DM_OFF_TABLE, schema.WEBSITE_LOG_TABLE, schema.QUEUE_EVENT_TABLE, schema.PERSON_LOG_TABLE, schema.BLACKLISTED_TABLE, schema.WHITELISTED_TABLE, schema.ADMIN_TABLE, schema.BLACKLIST_ACCOUNT_TABLE, schema.BLACKLIST_ENTRY_TABLE, schema.BLACKLIST_REPORT_TABLE, schema.APPLICATION_TABLE]) db.delete(table).run();
	db.update(schema.QUEUE_TABLE).set({ readyCheckMinutes: null, readyCheckAttempts: 1n, longQueueSize: null, longQueueWaitMinutes: null, longQueueNote: null, holdRoleId: null }).run();
	db.update(schema.GUILD_TABLE).set({ maxHolds: 0n, holdIntervalMinutes: 1440n, holdMinutes: 30n, readyCheckChannelId: null, awayChannelId: null, awayMessageId: null, logChannelId: null, logScope: null, blacklistRoleId: null, blacklistReviewChannelId: null, blacklistFormChannelId: null, blacklistFormMessageId: null, blacklistViewRoleId: null, applicationsToggle: false, applicationQuestions: [] }).run(); applications.all = []; applications.error = null;
	main.msgs.clear(); checks.msgs.clear(); log.msgs.clear(); state.cannotSeeChecks.clear(); dms.clear(); privates.length = 0; state.dmsBlocked = false; state.privateFails = false; state.roles.clear(); state.cannotPing = false; state.gone.clear();
	await redraw();
	await DisplayUtils.insertDisplays(new Store(guild), new Store(guild).dbQueues(), "51");
	await redraw();
});

test("commands are valid for Discord", () => {
	for (const command of COMMANDS.values()) command.data.toJSON();
	assert.equal(COMMANDS.get("waitlist").adminOnly, true);
});

test("nothing new shows until an admin turns it on", async () => {
	await join("10"); await redraw();
	assert.deepEqual(boardButtons(1), [["Join", "Leave", "Call Next", "Pull"]]);
	assert.match(boardText(1), /<@10> \(user\\\\_10\)/);
	await minutes(600);
	assert.deepEqual(waiting(1), ["10"]);
	assert.equal(dms.size, 0);
});

test("Call Next asks for the channel, and only the called player sees it, after accepting", async () => {
	await join("10"); await join("10", 2); await join("11");
	assert.ok((await onBoard("20", "call-next")).modal);
	await call("20"); await redraw();
	const ping = find(main, "call-accept");
	assert.ok(!JSON.stringify([...main.msgs.values()]).includes("ch-20") && !JSON.stringify([...main.msgs.values()]).includes("ch\\\\-20"));
	assert.match(boardText(1), /Awaiting Response/);
	assert.deepEqual(boardButtons(1), [["Join", "Leave", "Call Next", "Pull", "Cancel Call"]]);
	assert.match((await onBoard("21", "call-next")).text(), /already been called/);
	assert.match((await press("11", ping.customId, ping)).text(), /isn't for you/);

	const yes = await press("10", ping.customId, ping);
	assert.match(yes.text(), /ch\\-20/); assert.equal(yes.out[0].ephemeral, true);
	assert.deepEqual(waiting(1), ["11"]); assert.deepEqual(waiting(2), ["10"]);
	assert.equal(find(main, "call-accept"), undefined);
	assert.equal(privates.at(-1).to, "20"); assert.match(privates.at(-1).content, /on the way.*ch\\-20/);
	assert.match(JSON.stringify((await slash("10", "positions", null)).out), /ch\\\\-20/);
	assert.doesNotMatch(JSON.stringify((await slash("11", "positions", null, { user: member("10").user })).out), /ch\\\\-20/);
});

test("Put back restores the old spot, for the leader only", async () => {
	await join("10"); await join("11"); await call("20");
	const ping = find(main, "call-accept"); await press("10", ping.customId, ping);
	const back = find(privates, "call-put-back");
	assert.match((await press("11", back.customId, back)).text(), /Only the person who made the call/);
	await press("20", back.customId, back);
	assert.deepEqual(waiting(1), ["10", "11"]);
	assert.match((await press("20", back.customId, back)).text(), /already been used/);
});

test("declining, not answering, leaving and cancelling", async () => {
	for (const u of ["10", "11", "12", "13"]) await join(u);
	await call("20"); let ping = find(main, "call-decline"); await press("10", ping.customId, ping);
	assert.deepEqual(waiting(1), ["11", "12", "13"]); assert.match(privates.at(-1).content, /can't make it/);

	await call("20"); await minutes(4); assert.equal(waiting(1).length, 3);
	await minutes(1); assert.deepEqual(waiting(1), ["12", "13"]);
	assert.match(privates.at(-1).content, /didn't answer/); assert.match([...dm("11").msgs.values()].at(-1).content, /didn't answer a call/);
	assert.equal(find(main, "call-accept"), undefined);

	await call("20"); await onBoard("12", "leave"); assert.match(privates.at(-1).content, /no longer in the/);
	assert.equal(CallNextUtils.getActiveCall(G, 1n), undefined);

	await call("20"); await redraw();
	assert.match((await onBoard("14", "cancel-call")).text(), /Only the person who made the call/);
	await onBoard("20", "cancel-call"); assert.deepEqual(waiting(1), ["13"]);
	assert.ok([...main.msgs.values()].some(m => /Call Cancelled/.test(m.content) && !m.components.length));
});

test("calls survive a restart, and results fall back to the channel", async () => {
	await join("10"); await call("20");
	mock.timers.tick(60 * 60_000); // offline for an hour
	CallNextUtils.extendCallsAfterRestart(); await WaitlistUtils.tick();
	assert.deepEqual(waiting(1), ["10"]);
	state.privateFails = true;
	const ping = find(main, "call-accept"); await press("10", ping.customId, ping);
	const back = find(main, "call-put-back"); assert.match(back.content, /<@20>/); assert.ok(!back.content.includes("20."));
	await press("20", back.customId, back); assert.deepEqual(waiting(1), ["10"]); assert.equal(find(main, "call-put-back"), undefined);
});

test("leaders don't call themselves, but an admin can when testing alone", async () => {
	await join("10"); assert.match((await onBoard("10", "call-next")).text(), /can't call yourself/);
	await join("1", 2); assert.ok((await onBoard("1", "call-next", 2)).modal);
});

test("ready checks by DM: one for all queues, answered, ignored and blocked", async () => {
	assert.match((await slash("1", "waitlist", "set", { queues: "all", ready_check_every: 60 })).text(), /Updated/);
	for (const u of ["10", "11", "12"]) await join(u);
	await join("10", 2);
	await minutes(58); assert.equal(dms.size, 0);
	await minutes(3);
	const check = find(dm("10"), "ready-here"); assert.match(check.content, /Duskmanders.*Echopus.*<#51>/);
	assert.equal([...dm("10").msgs.values()].length, 1);
	const inDm = (u: string, id: string) => handle(interaction(u, "isButton", { customId: id, guild: null, guildId: null, member: null, message: {} }));
	assert.match((await inDm("10", check.customId)).text(), /kept your spot/);
	assert.match((await inDm("11", find(dm("11"), "ready-leave").customId)).text(), /left all your queues/);
	await minutes(10);
	assert.deepEqual(waiting(1), ["10"]); assert.deepEqual(waiting(2), ["10"]);
	assert.match([...dm("12").msgs.values()].at(-1).content, /didn't answer the ready check/);

	state.dmsBlocked = true; await minutes(60);
	const pub = find(main, "ready-here"); assert.match(pub.content, /<@10> still waiting/);
	assert.match((await press("11", pub.customId, pub)).text(), /isn't for you/);
	await press("10", pub.customId, pub); assert.equal(find(main, "ready-here"), undefined);
	await minutes(10); assert.deepEqual(waiting(1), ["10"]);
});

test("holds: skipped but keep their place, limited, and not treated as inactive afterwards", async () => {
	db.update(schema.QUEUE_TABLE).set({ readyCheckMinutes: 600n }).run();
	assert.match((await slash("1", "waitlist", "holds", { max_holds: 2 })).text(), /2 every 24h/);
	await join("10"); await join("11"); await redraw();
	assert.deepEqual(boardButtons(1), [["Join", "Leave", "Call Next", "Pull"], ["I am holding", "I need hold"]]);
	const cover = (u: string, who: string) => handle(interaction(u, "isUserSelectMenu", { customId: "hold-cover", users: { first: () => member(who).user } }));
	assert.match((await onBoard("30", "hold")).text(), /aren't in a queue/);
	assert.match((await cover("10", "10")).text(), /for yourself/);
	await cover("10", "40"); await redraw();
	assert.match(boardText(1), /holding for <@40>/);
	assert.match((await cover("11", "40")).text(), /already holding for that person/);
	await call("20"); assert.equal(CallNextUtils.getActiveCall(G, 1n).userId, "11");
	assert.match((await cover("11", "41")).text(), /been called/);
	await redraw(); assert.equal(boardButtons(1).length, 2); // Cancel Call joins the first row, the hold buttons stay put
	const ping = find(main, "call-accept"); await press("11", ping.customId, ping);
	assert.match((await onBoard("20", "call-next")).text(), /holding for someone/);
	assert.match((await onBoard("10", "hold")).text(), /press \*\*I am holding\*\* on the queue to get it back/);
	// covering for someone doesn't count as being inactive
	await minutes(30); await redraw(); assert.doesNotMatch(boardText(1), /holding for/); assert.equal(find(dm("10"), "ready-here"), undefined);
	await minutes(599); assert.equal(find(dm("10"), "ready-here"), undefined); await minutes(2); assert.ok(find(dm("10"), "ready-here"));
	await cover("10", "40"); await press("10", "hold-end"); assert.match((await onBoard("10", "hold")).text(), /used all 2/);
	assert.match((await slash("1", "waitlist", "hold-history")).text(), /<@10>: 2/);
});

test("a hold ends when the person leaves their last queue", async () => {
	await slash("1", "waitlist", "holds", { max_holds: 5 });
	const cover = (u: string, who: string) => handle(interaction(u, "isUserSelectMenu", { customId: "hold-cover", users: { first: () => member(who).user } }));
	await join("10"); await join("10", 2); await cover("10", "40");
	await onBoard("10", "leave"); assert.ok(HoldUtils.getHold(G, "10"), "still in another queue");
	await onBoard("10", "leave", 2); assert.equal(HoldUtils.getHold(G, "10"), undefined);
	await join("10"); await redraw(); assert.doesNotMatch(boardText(1), /holding for/);
	await call("20"); assert.equal(CallNextUtils.getActiveCall(G, 1n).userId, "10", "can be called again");
	await join("11"); await cover("11", "40"); // the person they covered isn't stuck either
	assert.ok(HoldUtils.getHold(G, "11"));
	db.delete(schema.MEMBER_TABLE).run(); await minutes(1); assert.equal(HoldUtils.getHold(G, "11"), undefined, "the queue was deleted");
});

test("long queue note shows only while the queue is long", async () => {
	assert.match((await slash("1", "waitlist", "set", { queues: "1", long_queue_over: 1 })).text(), /needs `long_queue_note`/);
	await slash("1", "waitlist", "set", { queues: "1", long_queue_over: 1, long_queue_note: "One hour runs please" });
	await join("10"); await redraw(); assert.doesNotMatch(boardText(1), /One hour/);
	await join("11"); await redraw(); assert.match(boardText(1), /Long queue:.*One hour runs please/);
	await slash("1", "waitlist", "set", { queues: "1", long_queue_over: 0 }); await redraw(); assert.doesNotMatch(boardText(1), /One hour/);
	assert.match((await slash("1", "waitlist", "get")).text(), /Duskmanders/);
	assert.match(JSON.stringify((await slash("11", "waitlist", "get")).out), /admin access/);
});

test("long queue note by longest wait appears on its own, right above the names", async () => {
	assert.match((await slash("1", "waitlist", "set", { queues: "1", long_queue_wait: "30", long_queue_note: "x" })).text(), /couldn't read/);
	await slash("1", "waitlist", "set", { queues: "1", long_queue_wait: "1h 30m", long_queue_note: "One hour runs please" });
	assert.match((await slash("1", "waitlist", "get")).text(), /longest wait over 1h 30m/);
	await join("10"); await redraw();
	await minutes(88); await join("11"); await minutes(0); await redraw(); assert.doesNotMatch(boardText(1), /One hour/);
	await minutes(3); await redraw(); assert.match(boardText(1), /Long queue/);
	await call("20"); await redraw();
	assert.match(board(1).embeds[0].description, /Awaiting Response[^]*Long queue:\*\* One hour runs please$/);
	await onBoard("10", "leave"); await redraw(); assert.doesNotMatch(boardText(1), /One hour/); // the next person hasn't waited long
	// either limit is enough, and turning one off keeps the other
	await slash("1", "waitlist", "set", { queues: "1", long_queue_over: 5 });
	await slash("1", "waitlist", "set", { queues: "1", long_queue_over: 0 });
	await redraw(); // so nothing else is waiting to update it, and the timer has to
	await minutes(100); await redraw(); assert.match(boardText(1), /One hour/);
	await slash("1", "waitlist", "set", { queues: "1", long_queue_wait: "off" }); await redraw(); assert.doesNotMatch(boardText(1), /One hour/);
	for (const [text, expected] of [["2h 30m", 150n], ["2h30", 150n], ["90m", 90n], ["2.5h", 150n], ["2:30", 150n], ["3 hours", 180n], ["45 mins", 45n], ["3d", 4320n], ["1d 12h", 2160n], ["7 days", 10080n], ["2d 30", null], ["0", 0n], ["30", null], ["", null], ["soon", null]] as const) {
		assert.equal(DurationUtils.parse(text), expected, text);
	}
});

test("ready checks use the separate channel only when DMs fail", async () => {
	assert.match((await slash("1", "waitlist", "check-channel", { channel: checks })).text(), /<#52>/);
	db.update(schema.QUEUE_TABLE).set({ readyCheckMinutes: 60n }).run();
	await join("10"); await join("11"); await minutes(61);
	assert.ok(find(dm("10"), "ready-here")); assert.equal(checks.msgs.size, 0);
	await press("10", find(dm("10"), "ready-here").customId, {}); await press("11", find(dm("11"), "ready-here").customId, {});

	state.dmsBlocked = true; state.cannotSeeChecks.add("11"); await minutes(61);
	const check = find(checks, "ready-here"); assert.match(check.content, /^<@10> still waiting/); assert.deepEqual(check.allowedMentions.users, ["10"]);
	assert.match(find(main, "ready-here").content, /^<@11>/, "someone who can't see the channel is asked where they can");
	await press("10", check.customId, check); assert.equal(find(checks, "ready-here"), undefined); assert.deepEqual(waiting(1), ["10", "11"]);
	await minutes(61); await minutes(10);
	assert.deepEqual(waiting(1), []); assert.match([...checks.msgs.values()].at(-1).content, /<@10> you didn't answer/);

	delete channels[52]; await join("10"); await minutes(61); assert.ok(find(main, "ready-here"), "falls back if the channel is deleted"); channels[52] = checks;
	await slash("1", "waitlist", "check-channel"); assert.equal(new Store(guild).dbGuild().readyCheckChannelId, null);
});

test("/afk statistics counts missed calls and checks separately, for admins only", async () => {
	db.update(schema.GUILD_TABLE).set({ logChannelId: "53", logScope: "all" as any }).run();
	const miss = async (u: string) => { await join(u); await call("20"); await minutes(5); };
	await miss("10"); await miss("10"); mock.timers.tick(8 * 24 * 60 * 60_000); await miss("10"); await miss("11");
	assert.equal(log.msgs.size, 4); assert.match(JSON.stringify([...log.msgs.values()].at(-1)), /<@11> didn't answer a call for \*\*Duskmanders\*\* from <@20>/);
	await join("12"); await call("20"); const no = find(main, "call-decline"); await press("12", no.customId, no); // answering isn't a miss
	await slash("1", "waitlist", "set", { queues: "all", ready_check_every: 60 });
	await join("13"); await join("13", 2); await minutes(61); await minutes(10);

	const [calls, missedChecks] = (await slash("1", "afk", "statistics")).out[0].embeds;
	assert.equal(calls.description, "1. <@10> (user\\_10): 1 in the last 7 days, 3 all time\n2. <@11> (user\\_11): 1 in the last 7 days, 1 all time");
	assert.equal(missedChecks.description, "1. <@13> (user\\_13): 1");
	mock.timers.tick(31 * 24 * 60 * 60_000);
	const later = (await slash("1", "afk", "statistics")).out[0].embeds;
	assert.match(later[0].description, /0 in the last 7 days, 3 all time/); assert.match(later[1].description, /None recorded/);
	for (let u = 100; u < 120; u++) db.insert(schema.MISSED_TABLE).values({ guildId: G, userId: String(u), type: "call" as any, queueNames: "x", time: 1n }).run();
	assert.equal((await slash("1", "afk", "statistics")).out[0].embeds[0].description.split("\n").length, 15);
	assert.match(JSON.stringify((await slash("11", "afk", "statistics")).out), /admin access/);
});

test("scheduled priority leaves hand-set priority alone and catches up after downtime", async () => {
	const role = "123456789012345678", vip = "223456789012345678";
	const HOUR = 60 * 60_000;
	member("10").roles.cache.set(role, {}); member("11").roles.cache.set(vip, {});
	mock.timers.setTime(Date.UTC(2027, 5, 1, 6, 0)); // 14:00 in Singapore
	const store = new Store(guild); const queue = store.dbQueues().get(1n);
	const schedule = (command: string, cron: string, subjectId: string) => ScheduleUtils.insertSchedules(new Store(guild), [queue], {
		guildId: G, command: command as any, cron, timezone: "asia/singapore", subjectId, isRole: true, ...(command === "prioritize_add" ? { priorityOrder: 5n } : {}),
	}).insertedSchedules[0];
	const add = schedule("prioritize_add", "0 19 * * *", role); const remove = schedule("prioritize_remove", "0 23 * * *", role);
	const priorities = () => new Store(guild).dbPrioritized().map(p => p.subjectId);
	await join("12"); await join("11"); await join("10");

	await ScheduleUtils.catchUpPriority(); assert.deepEqual(priorities(), [], "nothing was missed yet");
	mock.timers.tick(6 * HOUR); await ScheduleUtils.catchUpPriority(); await settle(); // offline through 19:00
	assert.deepEqual(priorities(), [role]); assert.deepEqual(waiting(1), ["10", "12", "11"]);
	mock.timers.tick(24 * HOUR); await ScheduleUtils.catchUpPriority(); await settle(); // missed "off" then "on" again
	assert.deepEqual(priorities(), [role]);
	mock.timers.tick(4 * HOUR); await ScheduleUtils.executeScheduledCommand(G, remove.id); await settle();
	assert.deepEqual(priorities(), []); assert.deepEqual(waiting(1), ["12", "11", "10"]);
	await ScheduleUtils.catchUpPriority(); assert.deepEqual(priorities(), [], "a switch that ran isn't repeated");

	PriorityUtils.insertPrioritized(new Store(guild), [queue], [], 1n);
	new Store(guild).insertPrioritized({ guildId: G, queueId: 1n, subjectId: role, isRole: true, priorityOrder: 2n }); // by an admin
	await ScheduleUtils.executeScheduledCommand(G, add.id); await ScheduleUtils.executeScheduledCommand(G, remove.id);
	assert.deepEqual(new Store(guild).dbPrioritized().map(p => p.priorityOrder), [2n]);
	ScheduleUtils.deleteSchedules(G, [add.id, remove.id]);
});

test("being put back changes the player's own message", async () => {
	await join("10"); await join("11"); await call("20");
	let ping = find(main, "call-accept"); const yes = await press("10", ping.customId, ping); assert.match(yes.text(), /Go to channel/);
	let back = find(privates, "call-put-back"); await press("20", back.customId, back);
	assert.match(yes.text(), /put back in your original position in the \*\*Duskmanders\*\* queue.*number 1/); assert.doesNotMatch(yes.text(), /Go to channel/);
	assert.equal(dm("10").msgs.size, 0);

	await call("20"); ping = find(main, "call-accept"); const late = await press("10", ping.customId, ping);
	late.editReply = async () => { throw new Error("Invalid Webhook Token"); }; // more than 15 minutes later
	back = find(privates, "call-put-back"); await press("20", back.customId, back);
	assert.match([...dm("10").msgs.values()].at(-1).content, /put back in your original position/);
});

test("the hold limit covers an interval that admins choose", async () => {
	await slash("1", "waitlist", "holds", { max_holds: 1, interval: "2h" });
	assert.match((await slash("1", "waitlist", "get")).text(), /30 minutes, 1 per person every 2h/);
	for (const bad of ["31d", "0", "5"]) assert.match((await slash("1", "waitlist", "holds", { interval: bad })).text(), /up to 30 days/);
	assert.equal(new Store(guild).dbGuild().holdIntervalMinutes, 120n);
	const cover = (u: string, who: string) => handle(interaction(u, "isUserSelectMenu", { customId: "hold-cover", users: { first: () => member(who).user } }));
	await join("10"); assert.match((await onBoard("10", "hold")).text(), /1 of 1 holds left. The limit covers the last 2h/);
	await cover("10", "40"); await press("10", "hold-end");
	assert.match((await onBoard("10", "hold")).text(), /used all 1 of your holds for the last 2h/);
	await minutes(121); assert.match((await onBoard("10", "hold")).text(), /1 of 1 holds left/);
	await slash("1", "waitlist", "holds", { interval: "3d" }); assert.match((await onBoard("10", "hold")).text(), /last 3 days/);
});

test("I need hold can ping a different role for each queue", async () => {
	const needHold = async (u: string, queueId = 1) => {
		await handle(interaction(u, "isModalSubmit", { customId: `hold-request:${queueId}`, fields: { getTextInputValue: () => "ch-7" } }));
		return find(main, "hold-answer");
	};
	const roleOf = (queueId: number) => new Store(guild).dbQueues().get(BigInt(queueId)).holdRoleId;
	const setRole = async (queues: string, role?: any, u = "1") => (await slash(u, "waitlist", "hold-role", { queues, role })).text();
	await slash("1", "waitlist", "holds", { max_holds: 1 });
	await setRole("1", { id: "70", mentionable: true }, "30"); assert.equal(roleOf(1), null, "admins only");
	assert.match(await setRole("1", { id: G, mentionable: true }), /won't ping everyone/); assert.equal(roleOf(1), null);

	state.roles.add("70").add("71");
	assert.doesNotMatch(await setRole("1", { id: "70", mentionable: true }), /won't notify/);
	assert.equal(roleOf(2), null, "other queues are left alone");
	state.cannotPing = true;
	assert.match(await setRole("2", { id: "71", mentionable: false }), /<@&71>.*Echopus[^]*won't notify anyone yet/);
	state.cannotPing = false;
	assert.match((await slash("1", "waitlist", "get")).text(), /Duskmanders.*<@&70>\n.*Echopus.*<@&71>/);

	let ask = await needHold("30");
	assert.match(ask.content, /^<@&70> <@30> needs someone.*Duskmanders/); assert.deepEqual(ask.allowedMentions, { parse: [], roles: ["70"] });
	ask = await needHold("31", 2);
	assert.match(ask.content, /^<@&71> <@31> needs someone.*Echopus/); assert.deepEqual(ask.allowedMentions, { parse: [], roles: ["71"] });

	state.roles.delete("70"); ask = await needHold("32"); // the role was deleted
	assert.match(ask.content, /^<@32> needs someone/); assert.deepEqual(ask.allowedMentions, { parse: [], roles: [] });
	await setRole("2"); ask = await needHold("33", 2); assert.match(ask.content, /^<@33> needs someone/); assert.equal(roleOf(1), "70");
});

test("I need hold: a queued helper is put on hold, others just help", async () => {
	await join("10"); await join("11"); await redraw();
	assert.deepEqual(boardButtons(1), [["Join", "Leave", "Call Next", "Pull"]]);
	await slash("1", "waitlist", "holds", { max_holds: 1 }); await redraw();
	assert.ok(board(1).components[1].components.every((b: any) => b.style === 1), "both are blue");

	const needHold = (u: string, channel = "ch-7") => handle(interaction(u, "isModalSubmit", { customId: "hold-request:1", fields: { getTextInputValue: () => channel } }));
	assert.match(JSON.stringify((await onBoard("30", "hold-request")).modal), /Which channel are you in/);
	assert.match((await needHold("30", "  ")).text(), /Add the channel/); assert.equal(find(main, "hold-answer"), undefined);
	await needHold("30"); let ask = find(main, "hold-answer");
	assert.match(ask.content, /^<@30> needs someone to hold their spot in \*\*Duskmanders/); assert.deepEqual(ask.allowedMentions, { parse: [], roles: [] });
	assert.match((await onBoard("30", "hold-request")).text(), /already asked/);
	assert.match((await press("30", ask.customId, ask)).text(), /can't hold for yourself/);
	assert.doesNotMatch(JSON.stringify([...main.msgs.values()]), /ch.{0,4}7"|ch-7/, "the channel isn't public"); assert.match((await needHold("30")).text(), /already asked/);
	const helped = await press("10", ask.customId, ask);
	assert.match(helped.text(), /Go to channel \*\*ch\\-7\*\*.*keep your place in every queue.*won't be called/); assert.match((await onBoard("10", "hold")).text(), /Channel: \*\*ch\\-7/); assert.equal(helped.out[0].ephemeral, true); assert.ok(find(helped.out, "hold-end"));
	assert.equal(find(main, "hold-answer"), undefined); assert.equal(privates.at(-1).to, "30"); assert.match(privates.at(-1).content, /<@10> \(user\\_10\) is coming/);
	await redraw(); assert.match(boardText(1), /<@10>.*holding for <@30>/); await call("20"); assert.equal(CallNextUtils.getActiveCall(G, 1n).userId, "11");
	assert.match((await press("12", ask.customId, ask)).text(), /already been answered/);
	assert.match((await onBoard("30", "hold-request")).text(), /already holding for you/);

	await needHold("31"); ask = find(main, "hold-answer");
	assert.match((await press("11", ask.customId, ask)).text(), /been called/); assert.match((await press("10", ask.customId, ask)).text(), /already holding for someone/);
	assert.match((await press("40", ask.customId, ask)).text(), /Go to channel \*\*ch\\-7.*not in a queue/); assert.equal(db.select().from(schema.HOLD_TABLE).all().length, 1);

	await press("10", "hold-end"); await needHold("32"); ask = find(main, "hold-answer");
	assert.match((await press("10", ask.customId, ask)).text(), /used all 1.*could be called/); assert.equal(db.select().from(schema.HOLD_TABLE).all().length, 1);

	await needHold("33"); ask = find(main, "hold-request-cancel");
	assert.match((await press("34", ask.customId, ask)).text(), /Only the person who asked/); await press("33", ask.customId, ask); assert.equal(find(main, "hold-answer"), undefined);
	await needHold("33"); await minutes(10); assert.equal(find(main, "hold-answer"), undefined); assert.match(privates.at(-1).content, /Nobody answered/);
	await needHold("33"); await join("12"); await handle(interaction("12", "isUserSelectMenu", { customId: "hold-cover", users: { first: () => member("33").user } }));
	assert.equal(find(main, "hold-answer"), undefined, "closed when someone holds directly");
});

test("activity checks give several chances before removing anyone", async () => {
	assert.match((await slash("1", "waitlist", "set", { queues: "1", ready_check_attempts: 11 })).text(), /1 to 10/);
	await slash("1", "waitlist", "set", { queues: "1", ready_check_every: 60, ready_check_answer: 5, ready_check_attempts: 3 });
	assert.match((await slash("1", "waitlist", "get")).text(), /5 min to answer, 3 chances/);
	await join("10"); await minutes(61);
	const only = (text: RegExp) => { const all = [...dm("10").msgs.values()]; assert.equal(all.length, 1); assert.match(all[0].content, text); };
	only(/check 1 of 3/); await minutes(5); only(/check 2 of 3/); await minutes(5); only(/last chance \(3 of 3\)/);
	assert.deepEqual(waiting(1), ["10"]); assert.equal(db.select().from(schema.MISSED_TABLE).all().length, 0);
	await minutes(5); only(/didn't answer 3 ready checks in a row/); assert.deepEqual(waiting(1), []);
	assert.equal(db.select().from(schema.MISSED_TABLE).all().length, 1, "counts as one miss");

	dm("10").msgs.clear(); await join("10"); await minutes(61); await minutes(5); only(/check 2 of 3/);
	const answer = find(dm("10"), "ready-here"); await handle(interaction("10", "isButton", { customId: answer.customId, guild: null, guildId: null, member: null, message: {} }));
	await minutes(5); assert.deepEqual(waiting(1), ["10"]); dm("10").msgs.clear(); await minutes(60); only(/check 1 of 3/); // answering starts over
});

const awayForm = (u: string, start: string, back: string, activity = "unavailable", id = "new") => handle(interaction(u, "isModalSubmit", {
	customId: `away-form:${id}`, fields: { getTextInputValue: (k: string) => ({ start, back } as any)[k], getStringSelectValues: () => [activity] },
}));
const dayText = async (date?: string) => (await slash("1", "away-admin", "day", { date })).out[0].embeds[0].description;

test("away dates are read however people type them, but never guessed", () => {
	const from = "2026-12-24";
	for (const [text, expected] of [
		["28 Dec", "2026-12-28"], ["Dec 28", "2026-12-28"], ["december 28th, 2026", "2026-12-28"], ["28dec", "2026-12-28"], ["2026-12-28", "2026-12-28"], ["12/28", "2026-12-28"],
		["28/12/2026", "2026-12-28"], ["Jan 5", "2027-01-05"], ["5/5", "2027-05-05"], ["24 dec", "2026-12-24"], ["1 Sept", "2027-09-01"],
	]) assert.equal(AwayDateUtils.parse(text, from), expected, text);
	assert.throws(() => AwayDateUtils.parse("5/6", from), /two different days.*"5 Jun" or "6 May"/);
	for (const bad of ["Feb 30", "soon", "", "13/13", "28", "32 Dec", "Foo 3", "2026-13-01"]) assert.throws(() => AwayDateUtils.parse(bad, from), /couldn't read/, bad);
});

test("time away: form, overlaps, changing and cancelling", async () => {
	mock.timers.setTime(Date.UTC(2026, 11, 24, 22));
	const form = (await slash("10", "away", "add")).modal;
	assert.deepEqual(form.components.map((c: any) => c.label), ["When are you leaving?", "When will you be back?", "How active will you be?"]);
	assert.deepEqual(form.components[2].component.options.map((o: any) => o.label), ["Limited", "Unavailable"]);

	const saved = await awayForm("10", "28 Dec", "Jan 5", "limited");
	assert.match(saved.text(), /Mon, Dec 28, 2026.*back \*\*Tue, Jan 5, 2027.*limited/); assert.equal(saved.deferred, true);
	assert.match((await awayForm("10", "3 Jan", "10 Jan")).text(), /already said you're away.*Nothing was saved/);
	assert.match((await awayForm("10", "5 Jan", "10 Jan")).text(), /Saved/, "leaving the day you're back is fine");
	for (const [start, back, why] of [["10 Feb", "2027-02-10", /isn't after you leave/], ["1 Dec", "10 Dec", /already over/], ["1 Feb 2027", "1 Mar 2029", /more than a year/], ["5/6", "7 Jun", /two different days/]] as const) {
		assert.match((await awayForm("10", start, back)).text(), why);
	}
	const fix = (await press("10", "away-retry")).modal; assert.equal(fix.components[0].component.value, "5/6"); assert.equal(fix.components[1].component.value, "7 Jun");
	assert.match((await awayForm("11", "20 Dec", "27 Dec")).text(), /Saved.*Dec 20, 2026/, "people can fill it in after leaving");

	const list = (await slash("10", "away", "list")).out[0]; assert.equal(list.ephemeral, true); assert.equal(list.components.length, 2);
	const edit = list.components[0].components[0].custom_id; const id = edit.split(":")[1];
	const change = (await press("10", edit)).modal; assert.equal(change.components[0].component.value, "2026-12-28"); assert.equal(change.components[2].component.options[0].default, true);
	assert.match((await awayForm("10", "2026-12-29", "2027-01-05", "unavailable", id)).text(), /Updated.*Dec 29/);
	assert.match((await press("11", edit)).text(), /already been cancelled/, "nobody can change someone else's");
	await press("11", `away-cancel:${id}`); assert.match((await awayForm("11", "1 Mar", "3 Mar", "limited", id)).text(), /has been cancelled/);
	assert.equal(db.select().from(schema.AWAY_TABLE).all().length, 3);
	assert.match((await press("10", `away-cancel:${id}`)).text(), /^Cancelled.*Dec 29/); assert.equal(db.select().from(schema.AWAY_TABLE).all().length, 2);
	assert.equal(waiting(1).length, 0);
});

test("time away: admins look up a person or a day, and nobody else can", async () => {
	mock.timers.setTime(Date.UTC(2026, 11, 24, 22));
	await awayForm("10", "20 Dec", "27 Dec", "limited"); await awayForm("10", "10 Jan", "12 Jan"); await awayForm("11", "24 Dec", "25 Dec");
	assert.match(await dayText(), /\*\*Unavailable\*\* \(1\)\n- <@11> \(user\\_11\), back Fri, Dec 25, 2026\n\n\*\*Limited\*\* \(1\)\n- <@10>/);
	assert.doesNotMatch(await dayText("25 Dec"), /<@11>/, "not away on the day they're back"); assert.match(await dayText("26 Dec"), /<@10>/); assert.match(await dayText("27 Dec"), /Nobody/); assert.match(await dayText("20 Dec"), /<@10>/);
	assert.match((await slash("1", "away-admin", "day", { date: "5/6" })).text(), /two different days/);
	const next = await press("1", "away-day:2027-01-11"); assert.equal(next.updated, true); assert.match(next.out[0].embeds[0].title, /Mon, Jan 11, 2027/); assert.match(next.out[0].embeds[0].description, /<@10>/);
	assert.deepEqual(next.out[0].components[0].components.map((b: any) => b.custom_id), ["away-day:2027-01-10", "away-day:2027-01-12"]);

	const person = async () => (await slash("1", "away-admin", "person", { user: member("10").user })).out[0].embeds[0].description;
	assert.match(await person(), /Away now[^]*Dec 20[^]*Coming up[^]*Jan 10/);
	mock.timers.setTime(Date.UTC(2027, 0, 20)); assert.match(await person(), /Last 90 days[^]*Jan 10[^]*Dec 20/); assert.doesNotMatch(await person(), /Away now/);
	for (const sub of ["person", "day", "channel"]) assert.match(JSON.stringify((await slash("11", "away-admin", sub, { user: member("10").user })).out), /admin access/);
	const sneaky = await press("11", "away-day:2027-01-11"); assert.doesNotMatch(JSON.stringify(sneaky.out), /<@10>/);
	mock.timers.setTime(Date.UTC(2027, 5, 1)); await awayForm("12", "2 Jun", "5 Jun"); assert.equal(db.select().from(schema.AWAY_TABLE).all().length, 1, "old entries are deleted");

	for (let u = 200; u < 320; u++) db.insert(schema.AWAY_TABLE).values({ guildId: G, userId: `1000000000000000${u}`, username: `a_long_username_${u}`, startDate: "2027-07-01", backDate: "2027-07-03", activity: (u % 2 ? "limited" : "unavailable") as any }).run();
	const long = await dayText("2 Jul"); assert.ok(long.length <= 4096); assert.match(long, /Unavailable\*\* \(60\)[^]*and \d+ more[^]*Limited\*\* \(60\)[^]*and \d+ more/);
});

test("the time away form lives in its own channel", async () => {
	mock.timers.setTime(Date.UTC(2026, 11, 24, 22));
	const before = main.msgs.size;
	await slash("1", "away-admin", "channel", { channel: checks });
	const panel = find(checks, "away-open"); assert.ok(panel); assert.equal(main.msgs.size, before, "nothing in the queue channel");
	assert.ok((await press("10", "away-open", panel)).modal);
	await awayForm("10", "28 Dec", "5 Jan"); assert.equal(checks.msgs.size, 1, "answers aren't posted");
	assert.match((await press("10", "away-mine", panel)).text(), /Dec 28/);
	await slash("1", "away-admin", "channel", { channel: log }); assert.equal(find(checks, "away-open"), undefined); assert.ok(find(log, "away-open"));
	await slash("1", "away-admin", "channel"); assert.equal(find(log, "away-open"), undefined);
	const real = checks.permissionsFor; checks.permissionsFor = () => ({ has: () => false });
	assert.match((await slash("1", "away-admin", "channel", { channel: checks })).text(), /can't post/); checks.permissionsFor = real;
	process.env.DEFAULT_SCHEDULE_TIMEZONE = "asia/singapore"; assert.equal(AwayDateUtils.today(), "2026-12-25"); delete process.env.DEFAULT_SCHEDULE_TIMEZONE;
});

test("calls are also sent by DM and can be answered there, unless someone turns that off", async () => {
	const inDm = (u: string, id: string) => handle(interaction(u, "isButton", { customId: id, guild: null, guildId: null, member: null, message: {} }));
	const dmTexts = (u: string) => [...dm(u).msgs.values()].map(m => m.content).join("|");
	await join("10"); await join("11"); await join("12"); await join("13");

	// answered in the DM
	await call("20", 1, "ch-9"); let ask = find(dm("10"), "call-accept"); assert.ok(find(main, "call-accept")); assert.doesNotMatch(dmTexts("10"), /ch.{0,2}-9/);
	assert.match(ask.content, /Duskmanders.*<#51>/);
	const yes = await inDm("10", ask.customId); assert.equal(yes.updated, true); assert.match(yes.text(), /Go to channel \*\*ch\\-9\*\*/); assert.deepEqual(yes.out[0].components, []);
	assert.deepEqual(waiting(1), ["11", "12", "13"]); assert.equal(find(main, "call-accept"), undefined); assert.match(privates.at(-1).content, /on the way/);
	assert.match((await inDm("10", ask.customId)).text(), /already finished/);
	const back = find(privates, "call-put-back"); await press("20", back.customId, back); assert.match(yes.text(), /put back/); assert.deepEqual(waiting(1), ["10", "11", "12", "13"]);
	dm("10").msgs.clear();

	// answered in the channel, then cancelled, then left: the DM goes away each time
	await call("20"); ask = find(main, "call-decline"); await press("10", ask.customId, ask); assert.equal(dm("10").msgs.size, 0);
	await call("20"); assert.equal(dm("11").msgs.size, 1); await redraw(); await onBoard("20", "cancel-call"); assert.equal(dm("11").msgs.size, 0);
	await call("20"); await onBoard("11", "leave"); assert.equal(dm("11").msgs.size, 0);

	// missed with DMs on: the call is swapped for the result
	await call("20"); await minutes(5); assert.equal(dm("12").msgs.size, 1); assert.match(dmTexts("12"), /didn't answer a call in time/); assert.equal([...main.msgs.values()].filter(m => m.content).length, 0 + [...main.msgs.values()].filter(m => /Cancelled/.test(m.content)).length);

	// turned off from the DM, without affecting the call
	await call("20"); const off = await inDm("13", find(dm("13"), "call-dm-off").customId); assert.match(off.text(), /won't get DMs.*Envy.*\/call-dms on/); assert.ok(CallNextUtils.getActiveCall(G, 1n));
	ask = find(main, "call-accept"); await press("13", ask.customId, ask); assert.equal(dm("13").msgs.size, 0);
	await join("13"); await call("20"); assert.equal(dm("13").msgs.size, 0); assert.ok(find(main, "call-accept"));
	await minutes(5); assert.equal(dm("13").msgs.size, 0, "no DM about missing it either"); assert.ok([...main.msgs.values()].some(m => /^<@13> You didn't answer a call in time/.test(m.content) && !m.components.length));
	assert.match((await slash("13", "call-dms", "on")).text(), /You'll get a DM/); await join("13"); await call("20"); assert.equal(dm("13").msgs.size, 1);
	ask = find(main, "call-accept"); await press("13", ask.customId, ask);
	assert.match((await slash("13", "call-dms", "off")).text(), /still be pinged/); await slash("13", "call-dms", "off");
	await join("13"); await call("20"); assert.equal(dm("13").msgs.size, 0);

	// blocked DMs don't stop the call
	ask = find(main, "call-accept"); await press("13", ask.customId, ask); state.dmsBlocked = true; await join("14"); await call("20"); assert.ok(find(main, "call-accept")); await minutes(5);
	assert.ok([...main.msgs.values()].some(m => /^<@14> You didn't answer/.test(m.content)));
});

// ====================================================================
//                             The website
// ====================================================================

const SITE = "http://localhost:39871";
process.env.CLIENT_ID = "1234";
process.env.WEBSITE_URL = SITE;
process.env.DISCORD_CLIENT_SECRET = "secret";
const { Website } = await import("../src/website/server.ts");
const siteServer = Website.start();
test.after(() => { siteServer.close(); });

// Stands in for Discord's login. The code is the id of whoever is logging in.
const realFetch = globalThis.fetch;
globalThis.fetch = (async (url: any, options: any) => {
	if (String(url).endsWith("/oauth2/token")) {
		assert.equal(options.body.get("redirect_uri"), `${SITE}/auth/callback`);
		return Response.json({ access_token: options.body.get("code") });
	}
	if (String(url).endsWith("/users/@me")) return Response.json({ id: options.headers.Authorization.split(" ")[1] });
	return realFetch(url, options);
}) as any;

async function logIn(u: string, page = "") {
	const start = await fetch(`${SITE}/login${page && `?page=${page}`}`, { redirect: "manual" });
	const cookie = start.headers.get("set-cookie").split(";")[0];
	const loginState = new URL(start.headers.get("location")).searchParams.get("state");
	const done = await fetch(`${SITE}/auth/callback?code=${u}&state=${loginState}`, { redirect: "manual", headers: { cookie } });
	const session = done.headers.getSetCookie().find(value => value.startsWith("session="))?.split(";")[0];
	return { session, location: done.headers.get("location") };
}
const getState = async (session: string): Promise<any> => (await fetch(`${SITE}/api/state`, { headers: { cookie: session ?? "" } })).json();
async function siteAct(session: string, body: any, origin = SITE): Promise<any> {
	const response = await fetch(`${SITE}/api/action`, { method: "POST", headers: { cookie: session ?? "", origin }, body: JSON.stringify(body) });
	const result = { status: response.status, ...await response.json() as any };
	await settle();
	return result;
}

test("website: only admins get in, and only while they're admins", async () => {
	assert.equal((await fetch(`${SITE}/`)).status, 200);
	assert.equal((await fetch(`${SITE}/api/state`)).status, 401);
	assert.equal((await siteAct(null, { type: "addQueue", name: "Nope" })).status, 401);
	assert.deepEqual(await logIn("30"), { session: undefined, location: "/?problem=access" });
	// A login has to be finished in the browser that started it
	const start = await fetch(`${SITE}/login`, { redirect: "manual" });
	const loginState = new URL(start.headers.get("location")).searchParams.get("state");
	const stolen = await fetch(`${SITE}/auth/callback?code=1&state=${loginState}`, { redirect: "manual" });
	assert.equal(stolen.headers.get("location"), "/?problem=login");

	const { session, location } = await logIn("1");
	assert.equal(location, "/");
	assert.equal((await getState(session)).me, "Name1");
	assert.equal((await siteAct(session, { type: "addQueue", name: "Nope" }, "https://elsewhere.example")).status, 403);
	assert.equal((await siteAct(session, { type: "constructor" })).status, 400);

	state.admins.delete("1");
	try {
		assert.equal((await siteAct(session, { type: "addQueue", name: "Nope" })).status, 401);
	}
	finally {
		state.admins.add("1");
	}
	assert.equal((await fetch(`${SITE}/api/state`, { headers: { cookie: session } })).status, 401, "logged out for good");
	assert.equal(new Store(guild).dbQueues().size, 2);
});

test("website: calling someone, and seeing the answer there instead of in Discord", async () => {
	const { session } = await logIn("1");
	await join("10"); await join("11"); await join("12");
	let queue = (await getState(session)).queues[0];
	assert.deepEqual(queue.people.map((p: any) => [p.name, p.tag]), [["Name10", "user_10"], ["Name11", "user_11"], ["Name12", "user_12"]]);
	const callIt = (channel: string, memberId = queue.next.id) => siteAct(session, { type: "call", queueId: "1", memberId, channel });
	assert.match((await callIt(" ")).error, /Add the channel/);
	assert.match((await callIt("7", queue.people[1].id)).error, /Name10 is next now/);
	assert.equal((await callIt("7")).message, "Called Name10");
	assert.match((await callIt("7")).error, /already been called/);
	const ping = find(main, "call-accept");
	assert.match(ping.content, /<@10> A spot is available[^]*Called by: <@1>/); assert.doesNotMatch(ping.content, /channel 7/);
	assert.ok(find(dm("10"), "call-accept"));

	const before = main.msgs.size;
	await press("10", ping.customId, ping);
	assert.ok(main.msgs.size < before, "nothing about the answer is posted");
	const site = await getState(session); queue = site.queues[0];
	assert.deepEqual(queue.onTheWay.map((p: any) => [p.name, p.channel]), [["Name10", "7"]]);
	assert.match((await getLog(session))[0].what, /Name10 is on the way to Duskmanders, channel 7/);
	assert.match((await siteAct(session, { type: "putBack", acceptedId: queue.onTheWay[0].id })).message, /old spot back/);
	assert.deepEqual(waiting(1), ["10", "11", "12"]);

	queue = (await getState(session)).queues[0];
	await callIt("8"); assert.match((await siteAct(session, { type: "cancelCall", queueId: "1" })).message, /Cancelled the call to Name10/);
	assert.equal(CallNextUtils.getActiveCall(G, 1n), undefined); assert.deepEqual(waiting(1), ["10", "11", "12"]);
	await call("20"); await press("10", find(main, "call-decline").customId, find(main, "call-decline"));
	assert.match(privates.at(-1).content, /can't make it/, "calls made in Discord still answer there");
});

test("website: move, remove, undo, and restore people the bot removed", async () => {
	const { session } = await logIn("1");
	for (const u of ["10", "11", "12"]) await join(u);
	const person = async (name: string) => (await getState(session)).queues[0].people.find((p: any) => p.name === name).id;
	const moved = await siteAct(session, { type: "move", memberId: await person("Name12"), direction: "up" });
	assert.deepEqual(waiting(1), ["10", "12", "11"]);
	await siteAct(session, moved.undo); assert.deepEqual(waiting(1), ["10", "11", "12"]);
	assert.match((await siteAct(session, { type: "move", memberId: await person("Name10"), direction: "up" })).error, /already first/);

	const gone = await siteAct(session, { type: "remove", memberId: await person("Name11") });
	assert.deepEqual(waiting(1), ["10", "12"]);
	assert.equal((await getState(session)).queues[0].removed.length, 0, "only people the bot removed are listed");
	assert.match((await siteAct(session, gone.undo)).message, /Name11 to number 2/); assert.deepEqual(waiting(1), ["10", "11", "12"]);
	assert.equal(dms.get("11"), undefined, "no DM for an undo");

	// missed call
	await call("20"); await minutes(6); assert.deepEqual(waiting(1), ["11", "12"]);
	let site = await getState(session);
	assert.deepEqual(site.queues[0].removed.map((p: any) => [p.name, p.why, p.rejoined]), [["Name10", "Missed a call", false]]);
	assert.match((await getLog(session))[0].what, /Name10 missed a call and was removed from Duskmanders/);
	await join("13"); await join("10"); assert.deepEqual(waiting(1), ["11", "12", "13", "10"]);
	const removedId = (await getState(session)).queues[0].removed[0].id;
	assert.match((await siteAct(session, { type: "restore", archivedId: removedId })).message, /Name10 to number 1/);
	assert.deepEqual(waiting(1), ["10", "11", "12", "13"]);
	assert.match([...dm("10").msgs.values()].at(-1).content, /put back in the \*\*Duskmanders\*\* queue in \*\*Envy\*\*. You're number 1/);

	// missed activity check
	db.update(schema.QUEUE_TABLE).set({ readyCheckMinutes: 30n }).run();
	await minutes(31); await minutes(11); assert.deepEqual(waiting(1), []);
	site = await getState(session);
	assert.equal(site.queues[0].removed.length, 4); assert.equal(site.queues[0].removed[0].why, "Missed an activity check");
	const twelve = site.queues[0].removed.find((p: any) => p.name === "Name12").id, eleven = site.queues[0].removed.find((p: any) => p.name === "Name11").id;
	await siteAct(session, { type: "restore", archivedId: twelve }); await siteAct(session, { type: "restore", archivedId: eleven });
	assert.deepEqual(waiting(1), ["11", "12"], "in their old order, whoever is restored first");
	state.gone.add("13");
	assert.match((await siteAct(session, { type: "restore", archivedId: site.queues[0].removed.find((p: any) => p.name === "Name13").id })).error, /no longer in the server/);
	await onBoard("11", "leave"); assert.match((await siteAct(session, { type: "restore", archivedId: eleven })).error, /can't be restored/, "not someone who left");
	const listed = site.queues[0].removed.find((p: any) => p.name === "Name10").id;
	await minutes(110); assert.ok((await getState(session)).queues[0].removed.some((p: any) => p.id === listed), "still listed before 2 hours");
	await minutes(15); assert.equal((await getState(session)).queues[0].removed.some((p: any) => p.id === listed), false);
	assert.match((await siteAct(session, { type: "restore", archivedId: listed })).error, /can't be restored/, "not after 2 hours");
});

test("website: queue and bot settings", async () => {
	const { session } = await logIn("1");
	const site = await getState(session);
	const fields = site.queueFields.flatMap((g: any) => g.fields);
	assert.equal(fields.length, 32);
	const own = ["id", "guildId"];
	assert.deepEqual(Object.keys(new Store(guild).dbQueues().get(1n)).filter(key => !own.includes(key)).sort(), fields.map((f: any) => f.key).sort(), "every queue setting is there");
	const save = (values: any, queueId = "1") => siteAct(session, { type: "saveQueue", queueId, values });
	assert.equal((await save(site.queues[0].settings)).message, "Nothing was changed");

	const values: any = {};
	for (const f of fields) {
		if (["name", "longQueueWaitMinutes"].includes(f.key)) continue;
		values[f.key] = f.type === "toggle" ? !site.queues[0].settings[f.key] : f.type === "number" ? 3 : f.type === "select" ? f.options.at(-1)[0] : "Hello";
	}
	assert.match((await save({ ...values, longQueueWaitMinutes: "2h 30m" })).message, /Saved settings/);
	let queue = new Store(guild).dbQueues().get(1n);
	assert.deepEqual([queue.lockToggle, queue.size, queue.holdRoleId, queue.longQueueWaitMinutes, queue.voiceDestinationChannelId, queue.header, queue.color], [true, 3n, "70", 150n, "61", "Hello", "Random"]);
	assert.deepEqual((await getState(session)).queues[0].settings, { ...values, name: "Duskmanders", longQueueWaitMinutes: "2h 30m" }, "reads back the same");
	assert.match((await save(site.queues[0].settings)).message, /Saved/);
	queue = new Store(guild).dbQueues().get(1n);
	assert.deepEqual([queue.lockToggle, queue.size, queue.holdRoleId, queue.longQueueNote], [false, null, null, null]);

	for (const [bad, group, error] of [
		[{ name: " " }, "General", /Add a name/], [{ name: "echopus" }, "General", /already a queue/], [{ callTimeoutMinutes: 0 }, "Calls and holds", /1 or more/],
		[{ readyCheckAttempts: 11 }, "Activity checks", /from 1 to 10/], [{ longQueueSize: 4 }, "Long queue note", /Add the note/], [{ longQueueWaitMinutes: "soon" }, "Long queue note", /like 2h 30m/],
		[{ holdRoleId: G }, "Calls and holds", /isn't there/], [{ size: 1.5 }, "General", /whole number/],
	] as any) {
		const result = await save(bad); assert.equal(result.status, 400); assert.equal(result.group, group); assert.match(result.error, error);
	}
	await save({ guildId: "1", id: 5 }); assert.equal(new Store(guild).dbQueues().get(1n).guildId, G, "only settings can be changed");

	const added = await siteAct(session, { type: "addQueue", name: "Zipangu", channelId: "52" }); assert.equal(added.message, "Added Zipangu"); await redraw();
	assert.match(JSON.stringify([...checks.msgs.values()]), /Zipangu/); assert.match((await siteAct(session, { type: "addQueue", name: "ZIPANGU" })).error, /already a queue/);
	const id = (await getState(session)).queues.at(-1).id;
	assert.equal((await siteAct(session, { type: "deleteQueue", queueId: id })).message, "Deleted Zipangu"); assert.equal(new Store(guild).dbQueues().size, 2);

	const bot = (v: any) => siteAct(session, { type: "saveBot", values: v });
	assert.match((await bot({ holdIntervalMinutes: "31d" })).error, /up to 30 days/); assert.match((await bot({ logChannelId: "999" })).error, /isn't there/);
	assert.match((await bot({ maxHolds: 2, holdIntervalMinutes: "12h", logChannelId: "53" })).message, /Saved bot settings/);
	const { maxHolds, holdIntervalMinutes, logChannelId, logScope } = new Store(guild).dbGuild(); assert.deepEqual([maxHolds, holdIntervalMinutes, logChannelId, logScope], [2n, 720n, "53", "all"]);
	const absences = (type: string, values?: any) => siteAct(session, { type, values });
	assert.match((await absences("postAwayForm")).error, /Choose a channel/);
	assert.match((await absences("saveAway", { awayChannelId: "999" })).error, /isn't there/);
	assert.match((await absences("saveAway", { awayChannelId: "52" })).message, /Posted the form in #channel-52/);
	const form = find(checks, "away-"); assert.ok(form, "the absence form was posted");
	await absences("postAwayForm"); assert.notEqual(find(checks, "away-").id, form.id); assert.equal(checks.msgs.has(form.id), false, "the old form is gone");
	assert.match((await absences("saveAway", { awayChannelId: "" })).message, /Removed the form/); assert.equal(find(checks, "away-"), undefined);
	assert.match(JSON.stringify([...log.msgs.values()]), /changed the bot settings.*on the website/);
	assert.match((await getLog(session))[0].what, /absence form/);
	assert.match((await getLog(session)).find((e: any) => /bot settings/.test(e.what)).what, /changed the bot settings: holds each person gets/);
});

test("website: the calendar shows everyone's time away, to admins only", async () => {
	await handle(interaction("10", "isModalSubmit", { customId: "away-form:new", fields: { getTextInputValue: (k: string) => ({ start: "today", back: "tomorrow" } as any)[k], getStringSelectValues: () => ["limited"] } }));
	db.insert(schema.AWAY_TABLE).values({ guildId: G, userId: "99", username: "left_the_server", startDate: "2020-01-30", backDate: "2020-02-02", activity: "unavailable" as any }).run();
	const get = (session: string) => fetch(`${SITE}/api/away`, { headers: { cookie: session ?? "" } });
	assert.equal((await get(null)).status, 401);
	const { session } = await logIn("1");
	state.gone.add("99");
	const { today, entries } = await (await get(session)).json() as any;
	assert.deepEqual(entries.map(({ id, user, ...entry }: any) => entry), [
		{ name: "left_the_server", tag: "left_the_server", start: "2020-01-30", back: "2020-02-02", limited: false },
		{ name: "Name10", tag: "user_10", start: today, back: AwayDateUtils.addDays(today, 1), limited: true },
	]);
});


test("website: a person's page, and ending or extending their hold", async () => {
	for (const path of ["person?id=10", "people?search=user", "access", "statistics"]) {
		assert.equal((await fetch(`${SITE}/api/${path}`)).status, 401, path);
	}
	let { session } = await logIn("1");
	const person = (u: string) => getPage(session, `person?id=${u}`);
	db.update(schema.GUILD_TABLE).set({ maxHolds: 2n }).run();
	await join("10"); await join("10", 2); await join("11"); await join("11", 2);
	assert.equal((await getPage(session, "person?id=x")).error, "I can't find that person.");
	assert.deepEqual((await getPage(session, "people?search=%40user_1")).people.map((p: any) => p.tag).sort().includes("user_10"), true);
	assert.deepEqual((await getPage(session, "people?search=")).people, []);

	await call("20"); await minutes(6);
	const ten = await person("10");
	assert.deepEqual(ten.queues.map((q: any) => [q.name, q.position]), [["Echopus", 1]]);
	assert.deepEqual([ten.name, ten.missedCalls, ten.missedChecks, ten.missed.map((m: any) => [m.call, m.queues, m.by])], ["Name10", { week: 1, total: 1 }, { month: 0, total: 0 }, [[true, "Duskmanders", "Name20"]]]);
	await minutes(8 * 24 * 60); ({ session } = await logIn("1")); // logins last 7 days
	assert.deepEqual((await person("10")).missedCalls, { week: 0, total: 1 });

	const hold = () => handle(interaction("11", "isUserSelectMenu", { customId: "hold-cover", users: { first: () => member("30").user } }));
	await hold();
	const queued = (await getState(session)).queues[0].people[0];
	assert.deepEqual([queued.user, queued.holding, queued.holdLeft], ["11", "Name30", 30]);
	assert.match((await siteAct(session, { type: "extendHold", userId: "11" })).message, /Name11's hold now has 1h left/);
	await minutes(40);
	assert.ok(HoldUtils.getHold(G, "11"), "still holding after the first 30 minutes");
	const eleven = await person("11");
	assert.deepEqual([eleven.hold, eleven.holdsUsed, eleven.maxHolds, eleven.holds.length], [{ covering: "Name30", left: 20 }, 1, 2, 1], "extending doesn't use up another hold");
	assert.match((await siteAct(session, { type: "endHold", userId: "11" })).message, /Ended Name11's hold/);
	assert.equal(HoldUtils.getHold(G, "11"), undefined);
	for (const type of ["endHold", "extendHold"]) assert.match((await siteAct(session, { type, userId: "11" })).error, /already ended/);
	assert.match((await getLog(session))[0].what, /ended Name11's hold/);
});

test("website: priority, blacklist, whitelist and admins", async () => {
	const { session } = await logIn("1");
	const list = async (name: string) => (await getPage(session, "access"))[name];
	const bothQueues = ["1", "2"];
	for (const u of ["10", "11", "12"]) await join(u);
	await join("11", 2);

	// priority
	assert.match((await siteAct(session, { type: "addPriority", subjectId: "", queueIds: ["1"], order: 5 })).error, /Choose a role or person/);
	assert.match((await siteAct(session, { type: "addPriority", subjectId: "12", queueIds: [], order: 5 })).error, /at least one queue/);
	assert.match((await siteAct(session, { type: "addPriority", subjectId: "12", queueIds: ["1"], order: "x" })).error, /whole number/);
	assert.match((await siteAct(session, { type: "addPriority", subjectId: G, isRole: true, queueIds: ["1"], order: 5 })).error, /role isn't there/, "not @everyone");
	assert.match((await siteAct(session, { type: "addPriority", subjectId: "12", isRole: false, queueIds: ["1"], order: 5, reason: "Helper" })).message, /Gave Name12 priority in Duskmanders/);
	assert.deepEqual(waiting(1), ["12", "10", "11"]);
	assert.match((await siteAct(session, { type: "addPriority", subjectId: "12", isRole: false, queueIds: ["1"], order: 5 })).error, /already on the list/);
	await siteAct(session, { type: "addPriority", subjectId: "12", isRole: false, queueIds: bothQueues, order: 5 });
	await siteAct(session, { type: "addPriority", subjectId: VIP, isRole: true, queueIds: ["1"], order: 2 });
	let priority = await list("priority");
	assert.deepEqual(priority.map((p: any) => [p.name, p.isRole, p.queueId, p.order, p.reason]), [["Elite", true, "1", 2, ""], ["Name12", false, "1", 5, "Helper"], ["Name12", false, "2", 5, ""]]);
	assert.match((await siteAct(session, { type: "savePriority", id: priority[1].id, order: 1, reason: "" })).message, /Changed/);
	priority = await list("priority"); assert.deepEqual([priority[0].name, priority[0].order, priority[0].reason], ["Name12", 1, ""]);
	const taken = await siteAct(session, { type: "removePriority", id: priority[0].id });
	assert.deepEqual(waiting(1), ["10", "11", "12"]); await siteAct(session, taken.undo); assert.deepEqual(waiting(1), ["12", "10", "11"]);
	db.update(schema.PRIORITIZED_TABLE).set({ isScheduled: true }).run();
	assert.equal((await siteAct(session, { type: "removePriority", id: (await list("priority"))[0].id })).undo, undefined);

	// blacklist
	member("11").roles.cache.set("70", {});
	const blocked = await siteAct(session, { type: "addBlacklist", subjectId: "70", isRole: true, queueIds: bothQueues, reason: "Test" });
	assert.equal(blocked.message, "Blocked the Hold helpers role from Duskmanders, Echopus and removed 1 person who was waiting");
	assert.deepEqual([waiting(1).includes("11"), waiting(2)], [false, []]);
	await join("11"); assert.equal(waiting(1).includes("11"), false);
	for (const { id } of await list("blacklist")) assert.ok((await siteAct(session, { type: "removeBlacklist", id })).undo);
	await join("11"); assert.equal(waiting(1).includes("11"), true);
	member("11").roles.cache.clear();

	// whitelist
	await siteAct(session, { type: "addWhitelist", subjectId: "13", isRole: false, queueIds: ["2"] });
	await join("14", 2); await join("13", 2); assert.deepEqual(waiting(2), ["13"]);
	const open = await siteAct(session, { type: "removeWhitelist", id: (await list("whitelist"))[0].id });
	await join("14", 2); assert.deepEqual(waiting(2), ["13", "14"]); await siteAct(session, open.undo); assert.equal((await list("whitelist")).length, 1);

	// admins
	assert.match((await siteAct(session, { type: "addAdmin", subjectId: "15", isRole: false })).message, /Made Name15 an admin/);
	assert.match((await siteAct(session, { type: "addAdmin", subjectId: "15", isRole: false })).error, /Name15 is already an admin/);
	const other = (await logIn("15")).session; const [admin] = await list("admins");
	assert.match((await siteAct(other, { type: "removeAdmin", id: admin.id })).error, /lock you out/);
	assert.match((await siteAct(session, { type: "removeAdmin", id: admin.id })).message, /Removed Name15/);
	assert.equal((await siteAct(other, { type: "addAdmin", subjectId: "15", isRole: false })).status, 401);
	assert.match((await siteAct(session, { type: "removeAdmin", id: admin.id })).error, /isn't there any more/);
});

test("website: schedules", async () => {
	const { session } = await logIn("1");
	const schedules = async () => (await getPage(session, "access")).schedules;
	const lock = { type: "addSchedule", command: "lock", cron: "0 18 * * 5", timezone: "america/chicago", queueIds: ["1"], channelId: "", reason: "" };
	assert.match((await siteAct(session, { ...lock, cron: "" })).error, /at least one day/);
	assert.match((await siteAct(session, { ...lock, timezone: "Mars" })).error, /timezone/);
	assert.match((await siteAct(session, { ...lock, command: "toString" })).error, /what should happen/);
	assert.match((await siteAct(session, { ...lock, channelId: "999" })).error, /can't post in that channel/);
	assert.match((await siteAct(session, { ...lock, command: "prioritize_add", order: 5 })).error, /role or person/);
	assert.match((await siteAct(session, lock)).message, /Scheduled "Lock the queue" for Duskmanders/);
	assert.match((await siteAct(session, lock)).error, /already scheduled/);
	assert.match((await siteAct(session, { ...lock, queueIds: ["1", "2"] })).message, /for Echopus/, "only where it's missing");
	assert.deepEqual((await schedules()).map((row: any) => [row.what, row.queueId, row.when, row.timezone]), [["Lock the queue", "1", "At 06:00 PM, only on Friday", "america/chicago"], ["Lock the queue", "2", "At 06:00 PM, only on Friday", "america/chicago"]]);

	const { id } = (await schedules())[0];
	const priority = { command: "prioritize_add", subjectId: VIP, isRole: true, order: 3, channelId: "52", reason: "Weekend" };
	assert.match((await siteAct(session, { ...lock, type: "saveSchedule", id, ...priority })).message, /"Give priority to the Elite role"/);
	let row = (await schedules()).find((s: any) => s.id === id);
	assert.deepEqual([row.what, row.who, row.order, row.channelId, row.reason], ["Give priority", "Elite", 3, "52", "Weekend"]);
	member("12").roles.cache.set(VIP, {});
	await join("10"); await join("12");
	await ScheduleUtils.executeScheduledCommand(G, BigInt(id)); await settle();
	assert.deepEqual(waiting(1), ["12", "10"], "it does what it says");
	member("12").roles.cache.clear();

	const deleted = await siteAct(session, { type: "removeSchedule", id });
	assert.equal((await schedules()).length, 1); await siteAct(session, deleted.undo);
	const again = (await schedules()).find((s: any) => s.command === "prioritize_add");
	assert.deepEqual({ ...again, id }, row);
	await siteAct(session, { ...lock, type: "saveSchedule", id: again.id, command: "unlock" });
	row = (await schedules()).find((s: any) => s.id === again.id); assert.deepEqual([row.what, row.subjectId, row.order, row.channelId], ["Unlock the queue", "", null, ""]);
	assert.match((await siteAct(session, { ...lock, type: "saveSchedule", id: again.id, queueIds: undefined, command: "lock", cron: "0 18 * * 5" })).message, /Changed/);
	const second = (await siteAct(session, { ...lock, cron: "5 18 * * 5" }), (await schedules()).at(-1).id);
	assert.match((await siteAct(session, { ...lock, type: "saveSchedule", id: second })).error, /already exists/);
	for (const { id } of await schedules()) await siteAct(session, { type: "removeSchedule", id });

	// Pulling on a schedule used to fail after announcing it, because there's nobody to answer
	db.update(schema.QUEUE_TABLE).set({ pullMessageDisplayType: "public" as any, dmOnPullToggle: false }).run();
	await siteAct(session, { ...lock, command: "pull", channelId: "52" });
	await ScheduleUtils.executeScheduledCommand(G, BigInt((await schedules())[0].id)); await settle();
	assert.deepEqual(waiting(1), ["10"], "the person with priority is pulled first");
	db.update(schema.QUEUE_TABLE).set({ pullMessageDisplayType: "private" as any, dmOnPullToggle: true }).run();
});

test("website: statistics count joins and how calls end", async () => {
	let { session } = await logIn("1");
	const get = (days = 7) => getPage(session, `statistics?days=${days}`);
	assert.equal((await get()).since, null);
	for (const u of ["10", "11", "12"]) await join(u);
	await minutes(60);
	await call("20"); await press("10", find(main, "call-accept").customId, find(main, "call-accept"));
	await call("20"); await press("11", find(main, "call-decline").customId, find(main, "call-decline"));
	await call("20"); await minutes(6);
	const stats = await get();
	const { joined, accepted, declined, missed, waited } = stats.queues[0];
	assert.deepEqual([joined, accepted, declined, missed, waited], [3, 1, 1, 1, 60]);
	assert.deepEqual([stats.queues[1].joined, stats.hours.reduce((sum: number, [, count]: any) => sum + count, 0)], [0, 3]);
	assert.ok(Math.abs(stats.hours[0][0] * 3_600_000 - stats.since) < 3_600_000);

	// The wait counts for the hour they joined, not the hour they left
	assert.deepEqual(stats.waits, [[stats.hours[0][0], 60, 1]]);

	// Putting someone back isn't a new person joining, and a cancelled call isn't an answer
	await siteAct(session, { type: "putBack", acceptedId: (await getState(session)).queues[0].onTheWay[0].id });
	const { next } = (await getState(session)).queues[0];
	await siteAct(session, { type: "call", queueId: "1", memberId: next.id, channel: "3" }); await siteAct(session, { type: "cancelCall", queueId: "1" });
	assert.deepEqual((await get()).queues[0], stats.queues[0]);
	mock.timers.tick(8 * 24 * 60 * 60_000); ({ session } = await logIn("1")); // logins last 7 days
	assert.deepEqual([(await get(7)).queues[0].joined, (await get(30)).queues[0].joined, (await get(5)).days], [0, 3, 7]);
	mock.timers.tick(83 * 24 * 60 * 60_000); await join("13");
	assert.equal(db.select().from(schema.QUEUE_EVENT_TABLE).all().length, 1, "older than 90 days is deleted");
});

test("website: members with the chosen role see the queue times page, and nothing else", async () => {
	const { session: admin } = await logIn("1");
	const status = async (session: string, path: string) => (await fetch(`${SITE}${path}`, { headers: { cookie: session ?? "" } })).status;
	const setRole = (timesRoleId: string) => siteAct(admin, { type: "saveBot", values: { timesRoleId } });
	await join("10"); await join("11");
	await minutes(60);
	await call("20"); await press("10", find(main, "call-accept").customId, find(main, "call-accept"));

	// Off until an admin picks a role
	member("12").roles.cache.set(VIP, {});
	assert.deepEqual(await logIn("12", "times"), { session: undefined, location: "/times?problem=access" });
	assert.equal((await setRole(VIP)).status, 200);
	assert.equal((await setRole("999")).status, 400, "not a role here");
	assert.deepEqual(await logIn("13", "times"), { session: undefined, location: "/times?problem=access" });

	// Members always land on the one page they can open
	const { session, location } = await logIn("12");
	assert.equal(location, "/times");
	assert.equal((await logIn("1", "times")).location, "/times");
	assert.equal((await logIn("1")).location, "/");
	assert.equal(await status(session, "/times"), 200);

	const times = await getPage(session, "members/times?days=7");
	assert.deepEqual(Object.keys(times).sort(), ["days", "hours", "isAdmin", "pages", "queue", "queues", "server", "since", "waits"]);
	assert.ok(!/Name1\d/.test(JSON.stringify(times)), "no names");
	assert.equal(times.isAdmin, false);
	assert.equal((await getPage(admin, "members/times")).isAdmin, true);
	const total = (rows: any[]) => rows.reduce((sum, row) => sum + row.at(-1), 0);
	assert.deepEqual([total(times.hours), total(times.waits)], [2, 1]);

	// One queue at a time, on both pages
	const [first, second] = times.queues.map((queue: any) => queue.id);
	for (const [who, page] of [[session, "members/times"], [admin, "statistics"]]) {
		const one = await getPage(who, `${page}?days=7&queue=${first}`), other = await getPage(who, `${page}?days=7&queue=${second}`), unknown = await getPage(who, `${page}?days=7&queue=999`);
		assert.deepEqual([one, other, unknown].map(result => [result.queue, total(result.hours), total(result.waits)]), [[first, 2, 1], [second, 0, 0], [null, 2, 1]]);
	}

	// Everything else still says no, without ending their login
	for (const path of ["state", "away", "access", "statistics", "log", "person?id=10", "people?search=Name"]) assert.equal(await status(session, `/api/${path}`), 401, path);
	assert.equal((await siteAct(session, { type: "addQueue", name: "Nope" })).status, 401);
	assert.equal((await fetch(`${SITE}/api/server`, { method: "POST", headers: { cookie: session, origin: SITE }, body: JSON.stringify({ id: guild.id }) })).status, 403);
	assert.equal(new Store(guild).dbQueues().size, 2);
	assert.equal(await status(session, "/api/members/times"), 200);
	assert.equal(await status(null, "/api/members/times"), 401);

	// Losing the role, or the admin choosing None, ends it
	member("12").roles.cache.clear();
	await minutes(1);
	assert.equal(await status(session, "/api/members/times"), 401);
	member("12").roles.cache.set(VIP, {});
	assert.equal(await status(session, "/api/members/times"), 401, "logged out for good");
	const again = await logIn("12");
	await setRole("");
	assert.equal(await status(again.session, "/api/members/times"), 401);
	member("12").roles.cache.clear();
});

test("website: what a person did in the last 24 hours", async () => {
	let { session } = await logIn("1");
	const logOf = async (u: string): Promise<string[]> => (await getPage(session, `person?id=${u}`)).log.map((entry: any) => entry.what);
	const accept = () => press("10", find(main, "call-accept").customId, find(main, "call-accept"));
	db.update(schema.GUILD_TABLE).set({ maxHolds: 5n }).run();
	await join("10"); await join("11"); await join("11");
	assert.deepEqual(await logOf("11"), ["Joined Duskmanders"], "joining again isn't a new entry");

	// calls
	await call("20"); await accept();
	await siteAct(session, { type: "putBack", acceptedId: (await getState(session)).queues[0].onTheWay[0].id });
	await call("20"); await onBoard("20", "cancel-call");
	await slash("10", "call-dms", "off");
	assert.deepEqual(await logOf("10"), [
		"Turned DMs for calls off",
		"Kept their spot in Duskmanders. The call was cancelled by Name20",
		"Was called for Duskmanders by Name20",
		"Was put back in their old spot in Duskmanders by Name1",
		"Accepted the call for Duskmanders and went to channel ch-20",
		"Was called for Duskmanders by Name20",
		"Joined Duskmanders",
	]);
	assert.deepEqual(await logOf("20"), ["Called Name10 for Duskmanders", "Called Name10 for Duskmanders"]);

	// removed and restored by an admin, whose own page has it too
	const [, eleven] = (await getState(session)).queues[0].people;
	const removed = await siteAct(session, { type: "remove", memberId: eleven.id }); await siteAct(session, removed.undo);
	assert.deepEqual((await logOf("11")).slice(0, 2), ["Was restored to number 2 in Duskmanders by Name1", "Was removed from Duskmanders by Name1"]);
	assert.deepEqual((await logOf("1")).slice(0, 2), ["On the website: restored Name11 to number 2 in Duskmanders", "On the website: removed Name11 from Duskmanders"]);
	await slash("1", "afk", "statistics"); assert.equal((await logOf("1"))[0], "Used /afk statistics");
	await slash("11", "afk", "statistics"); assert.equal((await logOf("11")).some(what => what.includes("/afk")), false, "they aren't an admin");

	// holds
	const hold = () => handle(interaction("11", "isUserSelectMenu", { customId: "hold-cover", users: { first: () => member("30").user } }));
	await hold(); await siteAct(session, { type: "extendHold", userId: "11" }); await press("11", "hold-end");
	await hold(); await minutes(31);
	await hold(); await onBoard("11", "leave");
	const log = await logOf("11");
	assert.deepEqual(log.slice(0, log.indexOf("Was restored to number 2 in Duskmanders by Name1")).sort(), [
		"Ended their hold", "Hold ended, because they're not in a queue any more", "Hold ran out", "Left Duskmanders",
		"Started a hold for Name30", "Started a hold for Name30", "Started a hold for Name30", "Was given 30 more minutes for their hold by Name1",
	]);

	// activity checks and missed calls
	await join("12"); db.update(schema.QUEUE_TABLE).set({ readyCheckMinutes: 30n, readyCheckAttempts: 2n }).run();
	await minutes(31); await press("12", find(dm("12"), "ready-here").customId, find(dm("12"), "ready-here"));
	await minutes(31); await minutes(11); await minutes(11);
	assert.deepEqual(await logOf("12"), [
		"Missed 2 activity checks and was removed from Duskmanders", "Was sent an activity check (2 of 2)", "Was sent an activity check (1 of 2)",
		"Answered the activity check", "Was sent an activity check (1 of 2)", "Joined Duskmanders",
	]);
	db.update(schema.QUEUE_TABLE).set({ readyCheckMinutes: null }).run();
	await join("13"); await call("20"); await minutes(6);
	assert.deepEqual((await logOf("13")).slice(0, 2), ["Missed the call for Duskmanders and was removed", "Was called for Duskmanders by Name20"]);

	// only for 24 hours
	await minutes(23 * 60); assert.ok((await logOf("13")).length);
	await minutes(2 * 60); ({ session } = await logIn("1"));
	assert.deepEqual([await logOf("13"), db.select().from(schema.PERSON_LOG_TABLE).all().length], [[], 0], "deleted, not just hidden");
});

test("website: who misses the most, like /afk statistics", async () => {
	const { session } = await logIn("1");
	const get = (days = 7) => getPage(session, `statistics?days=${days}`);
	assert.deepEqual([(await get()).missedCalls, (await get()).missedChecks], [{ days: 7, people: [] }, { days: 30, people: [] }]);
	const now = BigInt(Date.now()), day = 86_400_000n;
	const miss = (userId: string, type: string, daysAgo: bigint) => db.insert(schema.MISSED_TABLE).values({ guildId: G, userId, type: type as any, queueNames: "Duskmanders", time: now - daysAgo * day }).run();
	const { MissedType } = await import("../src/types/db.types.ts");
	for (const days of [1n, 20n, 200n]) miss("10", MissedType.Call, days);
	miss("11", MissedType.Call, 2n); miss("11", MissedType.Call, 3n);
	miss("12", MissedType.ReadyCheck, 5n); miss("12", MissedType.ReadyCheck, 40n);
	const stats = await get(90);
	assert.deepEqual(stats.missedCalls.people, [{ user: "10", name: "Name10", recent: 1, total: 3 }, { user: "11", name: "Name11", recent: 2, total: 2 }]);
	assert.deepEqual(stats.missedChecks.people, [{ user: "12", name: "Name12", total: 1 }]);
	for (let i = 40; i < 60; i++) miss(String(i), MissedType.Call, 1n);
	assert.equal((await get()).missedCalls.people.length, 15);
});

test("website: filters in the change log", async () => {
	assert.equal((await fetch(`${SITE}/api/log`)).status, 401);
	let { session } = await logIn("1");
	state.admins.add("2"); const other = (await logIn("2")).session;
	const what = async (filters = "") => (await getLog(session, filters)).map(entry => entry.what);
	for (const u of ["10", "11", "12"]) await join(u);
	await join("10", 2);

	await siteAct(session, { type: "remove", memberId: (await getState(session)).queues[0].people[2].id });
	await siteAct(other, { type: "addWhitelist", subjectId: "11", isRole: false, queueIds: ["2"] });
	const [entry] = (await getPage(session, "access")).whitelist; await siteAct(other, { type: "removeWhitelist", id: entry.id });
	await siteAct(other, { type: "saveBot", values: { maxHolds: 1 } });
	const { next } = (await getState(session)).queues[0];
	await siteAct(session, { type: "call", queueId: "1", memberId: next.id, channel: "3" });
	await press("10", find(main, "call-accept").customId, find(main, "call-accept"));
	await call("20"); await minutes(6);

	const counts: any = {};
	for (const type of ["", "calls", "people", "access", "settings", "missed", "nonsense"]) counts[type] = (await what(`type=${type}`)).length;
	assert.deepEqual(counts, { "": 7, calls: 2, people: 1, access: 2, settings: 1, missed: 1, nonsense: 7 });
	assert.deepEqual(await what("type=missed"), ["Name11 missed a call and was removed from Duskmanders"]);
	assert.deepEqual((await what("type=calls")), ["Name10 is on the way to Duskmanders, channel 3", "called Name10 for Duskmanders"]);

	assert.deepEqual((await getPage(session, "log")).admins, [["1", "Name1"], ["2", "Name2"]]);
	assert.equal((await what("who=2")).length, 3); assert.equal((await what("who=bot")).length, 2);
	assert.deepEqual(await what("who=2&type=access"), ["removed Name11 from the whitelist of Echopus", "added Name11 to the whitelist of Echopus"]);
	assert.deepEqual([(await what("who=2&type=missed")), (await what("who=99"))], [[], []]);

	assert.equal((await what("search=ECHOPUS")).length, 2); assert.equal((await what("search=name11")).length, 3, "finds people the bot removed too");
	assert.equal((await what("search=name2&type=settings")).length, 1, "and who did it");

	await minutes(2 * 24 * 60); await siteAct(session, { type: "saveBot", values: { maxHolds: 2 } });
	assert.deepEqual([(await what("days=1")).length, (await what("days=7")).length, (await what("days=5")).length], [1, 8, 8]);

	for (let i = 0; i < 230; i++) db.insert(schema.MISSED_TABLE).values({ guildId: G, userId: "12", type: "call" as any, queueNames: "Echopus", time: BigInt(Date.now()) }).run();
	const page = await getPage(session, "log?type=missed"); assert.deepEqual([page.total, page.entries.length], [231, 100]);
	assert.deepEqual([(await what("type=missed&pages=3")).length, (await what("type=missed&pages=x")).length, (await what("type=missed&pages=3&search=echopus")).length], [231, 100, 230]);
});

test("priority times: reading, writing and checking them", async () => {
	const { findWindows, isActive, isOverlapping, toCrons } = await import("../src/website/priority-times.ts");
	const times = (days: number[], start: string, end: string, later = 0) => ({ days, start, end, later, timezone: "america/chicago" });
	const row = (id: number, command: string, cron: string, timezone = "america/chicago"): any => ({ id: BigInt(id), command, cron, timezone });
	const read = (...rows: any[]) => findWindows(rows).map(window => window.times);

	const all = [0, 1, 2, 3, 4, 5, 6];
	for (const sample of [times([5], "18:00", "22:00", 2), times([5, 6], "20:30", "02:05", 1), times(all, "09:00", "10:00"), times(all, "18:00", "02:00", 1), times([1, 3], "00:00", "23:59")]) {
		const crons = toCrons(sample);
		assert.deepEqual(read(row(1, "prioritize_add", crons.add), row(2, "prioritize_remove", crons.remove)), [sample]);
	}
	assert.deepEqual(toCrons(times([5, 6], "20:30", "02:05", 1)), { add: "30 20 * * 5,6", remove: "5 2 * * 0,6" });
	assert.deepEqual(read(row(1, "prioritize_add", "0 18 * * MON-FRI"), row(2, "prioritize_remove", "0 22 * * 1-5")), [times([1, 2, 3, 4, 5], "18:00", "22:00")], "written by hand");
	assert.equal(read(row(1, "prioritize_add", "0 18 * * 1"), row(2, "prioritize_remove", "0 22 * * 1", "europe/london")).length, 0);
	assert.equal(read(row(1, "prioritize_add", "*/5 * * * *"), row(2, "prioritize_remove", "0 22 * * 1")).length, 0);
	assert.equal(read(row(1, "prioritize_add", "0 18 * * 1")).length, 0, "nothing takes it away");
	assert.deepEqual(read(row(1, "prioritize_add", "0 8 * * 1"), row(2, "prioritize_remove", "0 22 * * 1"), row(3, "prioritize_add", "0 18 * * 1"), row(4, "prioritize_remove", "0 9 * * 1")).map(t => [t.start, t.end]), [["08:00", "09:00"], ["18:00", "22:00"]]);

	assert.equal(isOverlapping([times([5, 6], "18:00", "19:00", 1)]), true);
	assert.equal(isOverlapping([times([5], "18:00", "18:00", 7)]), true, "that's all the time");
	assert.equal(isOverlapping([times([1], "18:00", "20:00"), times([1], "20:00", "21:00")]), true, "they touch");
	assert.equal(isOverlapping([times([6], "18:00", "02:00", 1), times([0], "03:00", "04:00")]), false);

	// Friday Jan 1 2027 at 18:00 in Chicago is midnight UTC
	const weekend = times([5], "18:00", "22:00", 2);
	const at = (iso: string) => isActive(weekend, new Date(iso));
	assert.deepEqual([at("2027-01-01T23:59:00Z"), at("2027-01-02T00:00:00Z"), at("2027-01-03T12:00:00Z"), at("2027-01-04T03:59:00Z"), at("2027-01-04T04:00:00Z")], [false, true, true, true, false]);
	assert.equal(isActive(times([6], "23:00", "01:00", 1), new Date("2027-01-03T06:30:00Z")), true, "from Saturday into Sunday");
});

test("website: priority at certain times", async () => {
	const OTHER = "700000000000000002"; guild.roles.cache.set(OTHER, role(OTHER, "Vets"));
	const { session } = await logIn("1");
	const page = () => getPage(session, "access");
	const on = { days: [0, 1, 2, 3, 4, 5, 6], start: "00:00", end: "23:59", later: 0, timezone: "america/chicago", channelId: "" };
	const today = new Date(Date.now()).getUTCDay(); const farDay = (today + 3) % 7;
	const off = { ...on, days: [farDay], start: "10:00", end: "12:00" };
	const give = { type: "addPriority", subjectId: VIP, isRole: true, queueIds: ["1", "2"], order: 3, reason: "Weekend" };
	member("12").roles.cache.set(VIP, {}); member("13").roles.cache.set(OTHER, {});
	for (const u of ["10", "11", "12", "13"]) await join(u);

	assert.match((await siteAct(session, { ...give, times: { ...on, days: [] } })).error, /at least one day/);
	assert.match((await siteAct(session, { ...give, times: { ...on, end: "" } })).error, /starts and ends/);
	assert.match((await siteAct(session, { ...give, times: { ...on, start: "12:00", end: "11:00" } })).error, /end after it starts/);
	assert.match((await siteAct(session, { ...give, times: { ...on, end: "05:00", later: 1 } })).error, /still be on/);
	assert.match((await siteAct(session, { ...give, times: { ...on, timezone: "Mars" } })).error, /timezone/);
	assert.match((await siteAct(session, { ...give, times: { ...on, channelId: "999" } })).error, /can't post/);
	assert.equal((await page()).times.length, 0, "nothing was saved");

	// it applies straight away if it should be on now
	assert.match((await siteAct(session, { ...give, times: on })).message, /Gave the Elite role priority at certain times in Duskmanders, Echopus/); await settle();
	assert.deepEqual(waiting(1), ["12", "10", "11", "13"]);
	let access = await page();
	assert.deepEqual(access.times.map((row: any) => [row.name, row.queueId, row.order, row.reason, row.isOn, row.times]), [["Elite", "1", 3, "Weekend", true, on], ["Elite", "2", 3, "Weekend", true, on]]);
	assert.deepEqual([access.priority, access.schedules], [[], []], "listed once, not three times");
	assert.match((await siteAct(session, { ...give, times: off })).error, /at some of those times/);
	assert.match((await siteAct(session, { ...give, queueIds: ["1"] })).error, /already/);

	// other role, both queues at once
	const save = { type: "savePriority", subjectId: OTHER, isRole: true, order: 1, reason: "", times: on, windowIds: access.times.map((row: any) => row.id) };
	assert.match((await siteAct(session, save)).message, /Changed the priority of the Vets role in Duskmanders, Echopus/); await settle();
	assert.deepEqual(waiting(1), ["13", "10", "11", "12"]);
	assert.match((await siteAct(session, save)).error, /isn't there/, "the old ids are gone");

	// moving it to another day turns it off now, then all the time turns it on
	access = await page(); const [first] = access.times;
	await siteAct(session, { ...save, windowIds: [first.id], times: off }); await settle();
	assert.deepEqual(waiting(1), ["10", "11", "12", "13"]);
	access = await page(); assert.deepEqual(access.times.map((row: any) => [row.queueId, row.isOn]).sort(), [["1", false], ["2", true]]);
	const moved = access.times.find((row: any) => row.queueId === "1");
	await siteAct(session, { ...save, windowIds: [moved.id], times: null }); await settle();
	access = await page(); assert.deepEqual([waiting(1)[0], access.times.length, access.priority.map((row: any) => [row.name, row.scheduled])], ["13", 1, [["Vets", false]]]);
	assert.match((await siteAct(session, { ...give, subjectId: OTHER, queueIds: ["1"], times: off })).error, /all the time/);

	// and back to certain times, for another role
	await siteAct(session, { type: "savePriority", id: access.priority[0].id, subjectId: VIP, isRole: true, order: 2, reason: "", times: on }); await settle();
	access = await page(); assert.deepEqual([waiting(1)[0], access.priority], ["12", []]);

	// removing it, and undo
	const elite = access.times.find((row: any) => row.queueId === "1");
	const removed = await siteAct(session, { type: "removeTimes", id: elite.id }); await settle();
	assert.deepEqual([waiting(1), (await page()).times.length], [["10", "11", "12", "13"], 1]);
	await siteAct(session, removed.undo); await settle();
	assert.deepEqual([waiting(1)[0], (await page()).times.find((row: any) => row.queueId === "1").times], ["12", on]);

	// the bot's own schedules do the rest
	const [, removeId] = (await page()).times.find((row: any) => row.queueId === "1").id.split("-");
	await ScheduleUtils.executeScheduledCommand(G, BigInt(removeId)); await settle();
	assert.deepEqual([waiting(1)[0], (await page()).times.find((row: any) => row.queueId === "1").isOn], ["10", false]);

	// an entry with only one half still shows under Schedules, and isn't cut short
	await siteAct(session, { type: "addSchedule", command: "prioritize_add", cron: "*/7 * * * *", timezone: "america/chicago", subjectId: OTHER, isRole: true, order: 5, queueIds: ["1"], channelId: "", reason: "" });
	assert.deepEqual((await page()).schedules.map((row: any) => row.who), ["Vets"]);
	assert.ok((await getLog(session, "type=access")).length > 5);

	for (const { id } of (await page()).times) await siteAct(session, { type: "removeTimes", id });
	for (const { id } of (await page()).schedules) await siteAct(session, { type: "removeSchedule", id });
	member("12").roles.cache.clear(); member("13").roles.cache.clear(); guild.roles.cache.delete(OTHER);
});

// ====================================================================
//                           Guild blacklist
// ====================================================================

const playerForm = (u: string, ign: string, { target = "report", reason = "Took the loot and left", guild: guildName = "", categories = ["toxic"], user = null as string, files = [] as any[] } = {}) => handle(interaction(u, "isModalSubmit", {
	customId: `blacklist-form:${target}`, fields: {
		getTextInputValue: (k: string) => ({ ign, reason, guild: guildName } as any)[k], getStringSelectValues: () => categories,
		getSelectedUsers: () => user && { first: () => member(user).user },
		getUploadedFiles: () => new Map(files.map((file, index) => [index, file])),
	},
}));
const approve = (u: string, customId: string, categories = ["scammer", "kser"]) => handle(interaction(u, "isModalSubmit", { customId: customId.replace("approve", "approve-form"), fields: { getStringSelectValues: () => categories } }));
const REVIEWER = "40"; // has the role, but isn't a bot admin
const QUEUE_ADMIN = "41"; // is a bot admin, but doesn't have the role
const allText = (i: any) => JSON.stringify(i.out);
const entries = () => db.select().from(schema.BLACKLIST_ENTRY_TABLE).all();
async function setUpBlacklist() {
	member(REVIEWER).roles.cache.set(VIP, {});
	const done = await slash("1", "guild-blacklist", "setup", { role: { id: VIP }, review_channel: log, form_channel: checks });
	assert.match(done.text(), /can approve or decline/);
	db.insert(schema.ADMIN_TABLE).values({ guildId: G, subjectId: QUEUE_ADMIN, isRole: false }).run();
}

test("blacklist: nobody can report until it's set up, and only a server administrator can do that", async () => {
	assert.match((await slash("10", "report", null)).text(), /aren't set up yet/);
	assert.match((await playerForm("10", "Scammer")).text(), /aren't set up yet/);
	db.insert(schema.ADMIN_TABLE).values({ guildId: G, subjectId: QUEUE_ADMIN, isRole: false }).run();
	for (const u of ["10", QUEUE_ADMIN]) assert.match(allText(await slash(u, "guild-blacklist", "setup", { role: { id: VIP }, review_channel: log })), /Administrator permission/);
	db.delete(schema.ADMIN_TABLE).run();
	await setUpBlacklist();
	const panel = find(checks, "blacklist-report"); assert.ok(panel);
	assert.ok((await press("10", "blacklist-report", panel)).modal); assert.ok((await slash("10", "report", null)).modal);
	await slash("1", "guild-blacklist", "setup", { role: { id: VIP }, review_channel: log });
	assert.equal(find(checks, "blacklist-report"), undefined, "the old button is gone");
});

test("blacklist: a report is approved by the role, not by a bot admin", async () => {
	await setUpBlacklist(); dms.clear();
	assert.match((await playerForm("10", "Bad name!")).text(), /one name from the game.*Nothing was saved/);
	assert.equal((await press("10", "blacklist-retry")).modal.components[0].component.value, "Bad name!");
	assert.match((await playerForm("10", "Scammer", { files: [{ url: "https://x/a.exe", name: "a.exe", contentType: "application/exe" }] })).text(), /have to be pictures/);
	assert.match((await playerForm("10", "Scammer", { reason: "See [hi](https://evil.example/a_b.c) now", guild: "Foes", files: [{ url: "https://x/a.png", name: "a.png", contentType: "image/png" }] })).text(), /was sent/);
	assert.match((await playerForm("10", "sCAMMER", { reason: "See [hi](https://evil.example/a_b.c) now" })).text(), /already sent this report/);
	assert.deepEqual([...log.msgs.values()][0].allowedMentions, { roles: [VIP] });
	await playerForm("11", "scammer");
	const posted = [...log.msgs.values()]; assert.equal(posted.length, 2);
	assert.match(posted[0].content, new RegExp(`<@&${VIP}> New report`)); assert.equal(posted[0].files.length, 1);
	assert.equal(posted[0].embeds[0].description, "See \\[hi\\]\\(https://evil.example/a_b.c\\) now", "a link can't hide where it goes, and still works"); assert.match(JSON.stringify(posted[0].embeds), /Foes/); assert.equal(main.msgs.size, 2, "nothing in the queue channel");

	const approveId = posted[0].components[0].components[0].custom_id, decline = posted[0].components[0].components[1].custom_id;
	for (const u of ["10", QUEUE_ADMIN]) for (const id of [approveId, decline]) assert.match(allText(await press(u, id, posted[0])), /Only people who review/);
	assert.match(allText(await approve(QUEUE_ADMIN, approveId)), /Only people who review/);
	const picker = (await press(REVIEWER, approveId, posted[0])).modal.components[0].component;
	assert.deepEqual([picker.options.length, picker.min_values, picker.max_values], [9, 1, 9]);
	for (const categories of [[], ["made-up"]]) assert.match(allText(await approve(REVIEWER, approveId, categories)), /at least one category/);
	assert.equal(entries().length, 0, "nobody is added without a category");

	assert.match((await approve(REVIEWER, approveId)).text(), /on the blacklist now/);
	assert.deepEqual([entries()[0].categories, entries()[0].guildName], [["kser", "scammer"], "Foes"]); assert.match(JSON.stringify([...log.msgs.values()][0].embeds), /KSer, Scammer \(All Types\)/);
	assert.deepEqual(entries().map(entry => [entry.ign, entry.reporterName, entry.addedBy]), [["Scammer", "Name10", REVIEWER]]);
	assert.match([...dm("10").msgs.values()].at(-1).content, /on the blacklist now/); assert.equal(dm("11").msgs.size, 0, "the other report still needs an answer");
	const [first, second] = [...log.msgs.values()];
	assert.equal(first.components.length, 0); assert.match(JSON.stringify(first.embeds), /Approved by/);
	assert.equal(second.components.length, 1); assert.match(JSON.stringify(second.embeds), /Already on the blacklist.*KSer, Scammer/);
	assert.match(allText(await press(REVIEWER, approveId, posted[0])), /already been approved/); assert.match(allText(await approve(REVIEWER, approveId)), /already been approved/);
});

test("blacklist: declining, with the reason sent to whoever reported it", async () => {
	await setUpBlacklist();
	await playerForm("10", "Innocent");
	const report = find(log, "blacklist-decline"), id = report.customId.split(":")[1];
	assert.ok((await press(REVIEWER, report.customId, report)).modal);
	const form = (u: string) => handle(interaction(u, "isModalSubmit", { customId: `blacklist-decline-form:${id}`, fields: { getTextInputValue: () => "No proof" } }));
	assert.match(allText(await form(QUEUE_ADMIN)), /Only people who review/);
	assert.match((await form(REVIEWER)).text(), /Declined/);
	assert.match([...dm("10").msgs.values()].at(-1).content, /wasn't added.*\n.*No proof/);
	assert.equal(entries().length, 0); assert.equal(find(log, "blacklist-decline"), undefined);
	for (const ign of ["One", "Two", "Three", "Four", "Five"]) assert.match((await playerForm("10", ign)).text(), /was sent/);
	assert.match((await playerForm("10", "Six6")).text(), /5 reports waiting/);
});

test("blacklist: every approved report about a player is kept", async () => {
	await setUpBlacklist();
	const waitingReport = () => find(log, "blacklist-approve");
	await playerForm("10", "Scammer", { reason: "Killstealing", guild: "Foes" }); await approve(REVIEWER, waitingReport().customId, ["kser"]);
	// Something else they did, which doesn't ping anyone
	assert.match((await playerForm("11", "scammer", { reason: "Sold a fake spot", guild: "Newguild", user: "13" })).text(), /was sent/);
	const again = waitingReport();
	assert.match(again.content, /^New report.*already on the blacklist/); assert.deepEqual(again.allowedMentions.roles, []);
	assert.match(JSON.stringify(again.embeds), /Other reports about them \(1\).*KSer.*Killstealing/);
	assert.match((await press(REVIEWER, again.customId, again)).modal.title, /Another report about scammer/);
	assert.match((await approve(REVIEWER, again.customId, ["sold-spot"])).text(), /history/);
	assert.match([...dm("11").msgs.values()].at(-1).content, /added to their history/);
	const [entry] = entries(); assert.equal(entries().length, 1);
	assert.deepEqual([entry.reason, entry.guildName, entry.categories], ["Killstealing", "Foes", ["kser", "sold-spot"]]);
	assert.match(allText(await slash(REVIEWER, "guild-blacklist", "find", { name: "Scammer" })), /Also reported for \(1\).*Sold Spot.*Sold a fake spot/);
	await join("13"); assert.deepEqual(waiting(1), [], "the account on the second report is blocked too");

	// A declined one is mentioned with the reason, and isn't in the history
	await playerForm("12", "Scammer", { reason: "Looked at me" });
	await handle(interaction(REVIEWER, "isModalSubmit", { customId: `blacklist-decline-form:${waitingReport().customId.split(":")[1]}`, fields: { getTextInputValue: () => "Not a reason" } }));
	await playerForm("12", "Scammer", { reason: "Hunted me" });
	assert.match(JSON.stringify(waitingReport().embeds), /reports about them \(3\).*Declined.*Looked at me.*Not a reason/);

	// The history is kept for good, and declined reports for 90 days
	mock.timers.tick(100 * 24 * 60 * 60_000); await approve(REVIEWER, waitingReport().customId, ["hunted-guildies"]);
	const { session } = await logIn("1"); const player = async () => (await getPage(session, "blacklist")).entries[0];
	assert.deepEqual((await player()).history.map((report: any) => [report.reason, report.reporter, report.guild, report.categories]), [["Sold a fake spot", "Name11", "Newguild", ["sold-spot"]], ["Hunted me", "Name12", null, ["hunted-guildies"]]]);
	assert.equal(db.select().from(schema.BLACKLIST_REPORT_TABLE).all().length, 3);
	db.insert(schema.ADMIN_TABLE).values({ guildId: G, subjectId: "42", isRole: false }).run();
	const { session: queueAdmin } = await logIn("42"); const removal = { type: "removePlayerReport", id: (await player()).history[0].id };
	assert.match((await siteAct(queueAdmin, removal)).error, /Only people who review/);
	await siteAct(session, removal); assert.equal((await player()).history.length, 1);

	// Taken off the blacklist, then reported again: the old reports are still shown
	await siteAct(session, { type: "removePlayer", id: (await player()).id }); assert.equal(entries().length, 0);
	await playerForm("12", "Scammer", { reason: "Back at it" });
	assert.match(waitingReport().content, new RegExp(`<@&${VIP}> New report`)); assert.match(JSON.stringify(waitingReport().embeds), /reports about them \(3\)/); assert.doesNotMatch(JSON.stringify(waitingReport().embeds), /Already on/);

	// Lots of long reports still fit in a Discord message
	for (let n = 0; n < 12; n++) db.insert(schema.BLACKLIST_REPORT_TABLE).values({ guildId: G, ign: "Scammer", ignKey: "scammer", reason: "-_*".repeat(400), reporterName: "x", time: BigInt(n), status: "declined" as any, note: "_".repeat(300), channelId: "700000000000000001", messageId: "700000000000000001" }).run();
	await playerForm("13", "Scammer", { reason: "*".repeat(1500), guild: "Foes" });
	for (const field of waitingReport().embeds[0].fields) assert.ok(field.value.length <= 1024);
	assert.match(JSON.stringify(waitingReport().embeds), /and \d+ more/);
});

test("blacklist: a player who was added by hand can be reported, and a report that couldn't be posted isn't lost", async () => {
	await setUpBlacklist(); await playerForm(REVIEWER, "Thief", { target: "add" });
	assert.match((await playerForm("10", "Thief", { reason: "Stole again" })).text(), /was sent/);
	assert.match(find(log, "blacklist-approve").content, /already on the blacklist/); assert.doesNotMatch(JSON.stringify(find(log, "blacklist-approve").embeds), /Other reports/);

	const { send } = log; log.msgs.clear(); log.send = async () => { throw new Error("Missing Access"); };
	try { assert.match((await playerForm("11", "Robber")).text(), /was saved, but I couldn't post it/); } finally { log.send = send; }
	const { GuildBlacklistUtils } = await import("../src/utils/guild-blacklist.utils.ts");
	await GuildBlacklistUtils.postMissingReports(new Store(guild)); await GuildBlacklistUtils.postMissingReports(new Store(guild));
	assert.equal(log.msgs.size, 1, "posted once"); assert.match((await approve(REVIEWER, find(log, "blacklist-approve").customId)).text(), /Robber.*on the blacklist now/);
});

test("blacklist: different ways of writing the same name in Discord", async () => {
	const cases: [displayName: string, username: string, isSame: boolean][] = [
		["Sam", "thief_", true], ["Sam", "x.thief.99", true], ["Sam", "thief123", true], ["Th\u00ecef", "sam", true], ["THIEF (Ann)", "sam", true],
		["Thief123", "sam", false], ["Thieves", "sam", false], ["Sam", "thiefking", false],
	];
	await setUpBlacklist(); await playerForm(REVIEWER, "Thief", { target: "add" });
	for (const [index, [displayName, username, isSame]] of cases.entries()) {
		const u = String(300 + index); member(u).displayName = displayName; member(u).user.username = username; await join(u);
		assert.equal(waiting(1).includes(u), !isSame, `${displayName} / ${username}`);
	}
	assert.equal([...log.msgs.values()].filter(m => /same name/.test(m.content)).length, 5);
});

test("blacklist: a waiting report doesn't keep anyone out, and a missed question is asked again", async () => {
	await setUpBlacklist(); member("310").displayName = "Crook"; member("311").displayName = "Crook";
	await playerForm("10", "Crook"); await join("310"); await onBoard("310", "leave"); await join("310");
	assert.deepEqual(waiting(1), ["310"]);
	const notes = [...log.msgs.values()].filter(m => /hasn't been approved yet/.test(m.content)); assert.equal(notes.length, 1); assert.deepEqual(notes[0].allowedMentions.roles, []);
	const { send } = log; log.send = async () => { throw new Error("Missing Access"); };
	try { await approve(REVIEWER, find(log, "blacklist-approve").customId); await join("311"); } finally { log.send = send; }
	assert.equal(find(log, "blacklist-same"), undefined); await join("311");
	assert.ok(find(log, "blacklist-same")); assert.deepEqual(waiting(1), ["310"]);
});

test("blacklist: a known Discord account is taken out of every queue and can't use them", async () => {
	await setUpBlacklist();
	await join("10"); await join("10", 2); await join("11");
	await playerForm("12", "Scammer", { user: "10" });
	await approve(REVIEWER, find(log, "blacklist-approve").customId);
	assert.deepEqual([waiting(1), waiting(2)], [["11"], []]);
	const said = allText(await onBoard("10", "join")); assert.match(said, /can't use the queues right now/); assert.ok(!/blacklist/i.test(said));
	for (const id of ["call-next", "hold", "hold-request"]) assert.match(allText(await onBoard("10", id)), /can't use the queues/);
	assert.match(allText(await slash("1", "members", "add", { queues: "all", user_1: member("10").user })), /Name10 is on the guild blacklist/);
	assert.deepEqual([waiting(1), waiting(2)], [["11"], []], "an admin can't add them either");
	assert.equal(find(log, "blacklist-same"), undefined, "nothing to ask");

	// The reviewer can take them off again in Discord
	const found = await slash(REVIEWER, "guild-blacklist", "find", { name: "SCAMMER" });
	const [edit, remove] = found.out[0].components[0].components.map((b: any) => b.custom_id);
	assert.equal((await press(REVIEWER, edit)).modal.components[0].component.value, "Scammer");
	await playerForm(REVIEWER, "Scammer", { target: edit.split(":")[1], guild: "Newguild", categories: ["macro", "toxic"] });
	assert.deepEqual([entries()[0].categories, entries()[0].guildName], [["toxic", "macro"], "Newguild"]);
	assert.match(allText(await slash(QUEUE_ADMIN, "guild-blacklist", "list")), /Newguild.*Toxic, Macro \/ Botter/);
	assert.match(allText(await press(QUEUE_ADMIN, remove)), /Only people who review/);
	const sure = (await press(REVIEWER, remove)).out[0].components[0].components[0].custom_id;
	await press(REVIEWER, sure); assert.equal(entries().length, 0);
	await join("10"); assert.deepEqual(waiting(1), ["11", "10"]);
});

test("blacklist: someone with the same name is kept out until a reviewer answers", async () => {
	await setUpBlacklist();
	await playerForm(REVIEWER, "Scammer", { target: "add" }); assert.equal(entries().length, 1);
	const names: Record<string, string> = { 10: "Ann | SCAMMER (EST)", 11: "Scammer", 12: "Scammers", 13: "NotScammer" };
	for (const [u, name] of Object.entries(names)) member(u).displayName = name;
	try {
		for (const u of Object.keys(names)) await join(u);
		assert.deepEqual(waiting(1), ["12", "13"], "only whole names count");
		const asked = () => [...log.msgs.values()].filter(m => /same name/.test(m.content));
		assert.equal(asked().length, 2);
		member("10").displayName = "Somebody Else";
		await join("10"); assert.deepEqual(waiting(1), ["12", "13"], "changing their name doesn't help"); assert.equal(asked().length, 2, "only asked once");

		const answer = (u: string, index: number, button: number) => press(u, asked()[index].components[0].components[button].custom_id, asked()[index]);
		assert.match(allText(await answer(QUEUE_ADMIN, 0, 1)), /Only people who review/);
		await answer(REVIEWER, 0, 0); await answer(REVIEWER, 0, 0).catch(() => null);
	}
	finally {
		for (const u of Object.keys(names)) member(u).displayName = `Name${u}`;
	}
	await join("10"); assert.deepEqual(waiting(1), ["12", "13"], "10 is blocked for good");
});

test("blacklist: the wrong person is let in, and people already waiting keep their spot until it's answered", async () => {
	await setUpBlacklist();
	member("10").displayName = "Scammer"; member("11").displayName = "Scammer";
	try {
		await join("10"); await join("11"); await join("12");
		await playerForm(REVIEWER, "Scammer", { target: "add" });
		assert.deepEqual(waiting(1), ["10", "11", "12"]);
		const asked = [...log.msgs.values()].filter(m => /They keep their spot/.test(m.content)); assert.equal(asked.length, 2);
		await press(REVIEWER, asked[0].components[0].components[1].custom_id, asked[0]);
		assert.match((await press(REVIEWER, asked[1].components[0].components[0].custom_id, asked[1])).text(), /even if they change their name/);
		assert.deepEqual(waiting(1), ["10", "12"]);
		await onBoard("10", "leave"); await join("10"); assert.deepEqual(waiting(1), ["12", "10"], "not asked again");

		// A changed name on the blacklist is a new question
		const id = String(entries()[0].id);
		await playerForm(REVIEWER, "Name12", { target: id });
		assert.ok(find(log, "blacklist-same")); await playerForm(REVIEWER, "Somebody", { target: id });
		assert.equal(find(log, "blacklist-same"), undefined, "the old question is closed");
		await onBoard("12", "leave"); await join("12"); assert.ok(waiting(1).includes("12"));
	}
	finally {
		member("10").displayName = "Name10"; member("11").displayName = "Name11";
	}
});

test("blacklist: admins can look, members can't", async () => {
	await setUpBlacklist();
	for (let n = 10; n < 30; n++) await playerForm(REVIEWER, `Player${n}`, { target: "add" });
	assert.match(allText(await playerForm(QUEUE_ADMIN, "Nope", { target: "add" })), /Only people who review/);
	for (const sub of ["list", "find", "add"]) assert.match(allText(await slash("10", "guild-blacklist", sub, { name: "Player10" })), /Only/, sub);
	assert.doesNotMatch(allText(await press("10", "blacklist-page:1")), /Player2/);
	const list = (await slash(QUEUE_ADMIN, "guild-blacklist", "list")).out[0]; assert.equal(list.ephemeral, true); assert.match(list.embeds[0].title, /20/);
	assert.match(allText(await press(QUEUE_ADMIN, "blacklist-page:1")), /Player29/);
	assert.equal((await slash(QUEUE_ADMIN, "guild-blacklist", "find", { name: "Player10" })).out[0].components.length, 0);
	assert.match((await slash(QUEUE_ADMIN, "guild-blacklist", "find", { name: "player1" })).text(), /look like it/);
});

test("blacklist: saying who else saw it", async () => {
	await setUpBlacklist();
	const form = await playerForm("10", "Scammer", { user: "13" }), select = form.out.at(-1).components[0].components[0];
	assert.match(select.custom_id, /^blacklist-witnesses:/);
	const choose = (u: string, ids: string[]) => handle(interaction(u, "isUserSelectMenu", { customId: select.custom_id, values: ids, users: new Map(ids.map(id => [id, { ...member(id).user, bot: id === "15" }])) }));
	assert.match(allText(await choose("10", ["10", "11", "12", "13", "15"])), /<@11>, <@12> saw it too/);
	assert.match(JSON.stringify(find(log, "blacklist-approve").embeds), /Seen by.*<@11> <@12>/); assert.deepEqual([dm("11").msgs.size, dm("12").msgs.size], [0, 0]);
	assert.match(allText(await choose("11", ["14"])), /can't be changed/, "someone else's report");
	await choose("10", ["12"]); await approve(REVIEWER, find(log, "blacklist-approve").customId);
	assert.match(JSON.stringify([...log.msgs.values()][0].embeds), /Seen by.*"<@12>"/); assert.match(allText(await choose("10", [])), /already been looked at/);
	assert.deepEqual((await getPage((await logIn("1")).session, "blacklist")).entries[0].witnesses, ["Name12"]);
	assert.equal((await slash("11", "report", null)).modal.components.length, 5);
});

test("website: the blacklist page for members", async () => {
	await setUpBlacklist(); db.update(schema.GUILD_TABLE).set({ timesRoleId: null }).run();
	const { session: admin } = await logIn("1"); const status = async (session: string, path: string) => (await fetch(`${SITE}/api/${path}`, { headers: { cookie: session } })).status;
	const setRoles = async (times: string, blacklist: string) => { await siteAct(admin, { type: "saveBot", values: { timesRoleId: times } }); await siteAct(admin, { type: "saveBlacklistSettings", values: { blacklistViewRoleId: blacklist } }); };
	await playerForm("10", "Scammer", { reason: "First", guild: "Foes", user: "13" }); await approve(REVIEWER, find(log, "blacklist-approve").customId, ["kser"]);
	await playerForm("11", "Scammer", { reason: "Second" }); await approve(REVIEWER, find(log, "blacklist-approve").customId, ["toxic"]);
	await playerForm("11", "Waiting1", { reason: "Not checked yet" });

	member("12").roles.cache.set("70", {});
	try {
		assert.deepEqual(await logIn("12", "blacklist"), { session: undefined, location: "/blacklist?problem=access" });
		await setRoles("", "70");
		const { session, location } = await logIn("12"); assert.equal(location, "/blacklist");
		const page = await getPage(session, "members/blacklist");
		assert.deepEqual([page.pages, page.isAdmin], [["/blacklist"], false]);
		assert.deepEqual(page.entries.map((entry: any) => [entry.ign, entry.guild, entry.categories, entry.reason, entry.history.map((report: any) => report.reason)]), [["Scammer", "Foes", ["kser", "toxic"], "First", ["Second"]]]);
		// No names, accounts, links to the private channel, or reports nobody has checked
		assert.doesNotMatch(JSON.stringify(page), /Name\d|user_|discord\.com|Waiting1|reporter|"by"|accounts|witnesses/);
		for (const path of ["state", "blacklist", "log", "access"]) assert.equal(await status(session, path), 401, path);
		assert.equal((await siteAct(session, { type: "addPlayer", ign: "Abc", reason: "x", categories: ["toxic"] })).status, 401);

		// Each page has its own role
		assert.equal(await status(session, "members/times"), 401); assert.equal(await status(session, "members/blacklist"), 200, "still logged in");
		assert.deepEqual(await logIn("12", "times"), { session: undefined, location: "/times?problem=access" });
		await setRoles("70", ""); assert.equal(await status(session, "members/blacklist"), 401); assert.equal(await status(session, "members/times"), 200);
		await setRoles("", ""); assert.equal(await status(session, "members/times"), 401);
		assert.equal((await logIn(REVIEWER, "blacklist")).location, "/blacklist", "reviewers don't need the role");
	}
	finally { member("12").roles.cache.clear(); await setRoles("", ""); }
});

test("website: the blacklist", async () => {
	const { session: owner } = await logIn("1");
	const save = (values: any, who = owner) => siteAct(who, { type: "saveBlacklistSettings", values });
	assert.match((await save({ blacklistRoleId: VIP })).error, /both the role and the channel/);
	assert.match((await save({ blacklistRoleId: VIP, blacklistReviewChannelId: "53", blacklistFormChannelId: "52" })).message, /Saved/);
	assert.ok(find(checks, "blacklist-report"));
	db.insert(schema.ADMIN_TABLE).values({ guildId: G, subjectId: QUEUE_ADMIN, isRole: false }).run();
	const { session: queueAdmin } = await logIn(QUEUE_ADMIN);
	const get = (who = owner) => getPage(who, "blacklist");
	await playerForm("10", "Scammer", { guild: "Foes" }); await playerForm("10", "Innocent");

	// A bot admin sees it, and can't do anything
	const seen = await get(queueAdmin); assert.deepEqual([seen.canReview, seen.canSetUp, seen.reports.length, seen.fields], [false, false, 2, []]);
	const [scammer, innocent] = seen.reports;
	for (const body of [{ type: "approveReport", id: scammer.id }, { type: "declineReport", id: scammer.id }, { type: "addPlayer", ign: "Abc", reason: "x" }, { type: "savePlayer", id: "1", ign: "Abc", reason: "x" }, { type: "removePlayer", id: "1" }, { type: "removePlayerAccount", id: "1" }, { type: "answerMatch", id: "1", isSame: false }]) {
		assert.match((await siteAct(queueAdmin, body)).error, /Only people who review/, body.type);
	}
	assert.match((await save({ blacklistRoleId: "70" }, queueAdmin)).error, /Administrator/); assert.match((await siteAct(queueAdmin, { type: "postReportForm" })).error, /Administrator/);
	assert.equal(entries().length, 0);

	assert.match((await siteAct(owner, { type: "approveReport", id: scammer.id })).error, /at least one category/); assert.match((await siteAct(owner, { type: "addPlayer", ign: "Abc", reason: "x", categories: ["nope"] })).error, /at least one category/);
	assert.match((await siteAct(owner, { type: "approveReport", id: scammer.id, categories: ["death-threats"] })).message, /on the blacklist now/);
	assert.match((await siteAct(owner, { type: "approveReport", id: scammer.id })).error, /already been approved/);
	await siteAct(owner, { type: "declineReport", id: innocent.id, note: "No proof" });
	assert.match((await siteAct(owner, { type: "addPlayer", ign: "scammer", reason: "x", categories: ["toxic"] })).error, /already on the blacklist/);
	assert.match((await siteAct(owner, { type: "addPlayer", ign: "two names", reason: "x" })).error, /one name/); assert.match((await siteAct(owner, { type: "addPlayer", ign: "Abc", reason: " " })).error, /what happened/);
	await join("11"); assert.match((await siteAct(owner, { type: "addPlayer", ign: "Thief", reason: "Took a drop", categories: ["scammer"], userId: "11" })).message, /Thief/); assert.deepEqual(waiting(1), []);
	const page = await get();
	assert.deepEqual(page.entries.map((entry: any) => [entry.ign, entry.reporter, entry.accounts.length]), [["Scammer", "Name10", 0], ["Thief", null, 1]]);
	assert.deepEqual([page.entries[0].guild, page.entries[0].categories], ["Foes", ["death-threats"]]); assert.match(page.entries[0].link, /discord\.com\/channels/); assert.deepEqual(page.declined.map((report: any) => [report.ign, report.note]), [["Innocent", "No proof"]]);

	const thief = page.entries[1];
	const remaining = async () => (await get()).declined.map((report: any) => report.ign);
	for (const ign of ["Aaa", "Bbb"]) { await playerForm("10", ign); await siteAct(owner, { type: "declineReport", id: (await get()).reports[0].id }); }
	assert.match((await siteAct(queueAdmin, { type: "deleteDeclined" })).error, /Only people who review/);
	assert.match((await siteAct(owner, { type: "deleteDeclined", id: scammer.id })).error, /nothing to delete/, "approved reports are safe");
	await siteAct(owner, { type: "deleteDeclined", id: (await get()).declined.find((report: any) => report.ign === "Aaa").id }); assert.deepEqual((await remaining()).sort(), ["Bbb", "Innocent"]);
	await siteAct(owner, { type: "deleteDeclined" }); assert.deepEqual(await remaining(), []); assert.equal(entries().length, 2);
	await siteAct(owner, { type: "savePlayer", id: thief.id, ign: "Thief2", reason: "Took two drops", guild: "Foes", categories: ["scammer", "sold-spot"] }); assert.equal((await get()).entries[1].accounts.length, 1, "editing keeps the account");
	await siteAct(owner, { type: "removePlayerAccount", id: thief.accounts[0].id }); await join("11"); assert.deepEqual(waiting(1), ["11"]);
	await siteAct(owner, { type: "removePlayer", id: thief.id }); assert.equal(entries().length, 1);
	const logged = (await getLog(owner, "type=blacklist")).map(entry => entry.what).join("\n");
	for (const text of [/approved the report about Scammer/, /declined the report about Innocent/, /added Thief/, /changed Thief to Thief2/, /took Thief2 off/]) assert.match(logged, text);
	assert.match((await save({ blacklistRoleId: "", blacklistReviewChannelId: "", blacklistFormChannelId: "" })).message, /Saved/); assert.equal(find(checks, "blacklist-report"), undefined);
});

// ====================================================================
//                       Applications to join
// ====================================================================

const NAME_QUESTION = "What is your IGN?", OLD_QUESTION = "What is your IGN, Level, and Class?";
function apply(u: string, name: string, { status = "SUBMITTED", question = NAME_QUESTION, daysAgo = 0, heardFrom = "a friend" } = {}) {
	const time = new Date(Date.now() - daysAgo * 24 * 60 * 60_000).toISOString();
	const request = {
		id: String(900000 + applications.all.length), created_at: time, reviewed_at: status === "SUBMITTED" ? null : time, application_status: status, guild_id: G, user_id: u, user: { id: u, username: `applicant${u}` },
		form_responses: [{ field_type: "TERMS", label: "Rules", values: ["Be nice"], response: true }, { field_type: "TEXT_INPUT", label: "Where or Who (list IGN) did you hear about the server from?", response: heardFrom }, { field_type: "TEXT_INPUT", label: question, response: name }],
	};
	applications.all.push(request);
	return request;
}
const sendEvent = async (type: string, d: any) => { await ClientHandler.handleRaw({ t: `GUILD_JOIN_REQUEST_${type}`, d: { guild_id: G, ...d } }); await settle(); };
const saved = () => db.select().from(schema.APPLICATION_TABLE).all();
const openQuestions = () => [...log.msgs.values()].filter(m => JSON.stringify(m.components ?? []).includes("blacklist-same"));
const turnOn = (session: string, questions = [NAME_QUESTION]) => siteAct(session, { type: "saveApplications", isOn: true, questions });

test("applications: turning it on", async () => {
	const { session: owner } = await logIn("1"); await setUpBlacklist(); const { session: queueAdmin } = await logIn(QUEUE_ADMIN);
	apply("200", "Newbie"); apply("201", "Veteran 120 Cleric", { status: "APPROVED", question: OLD_QUESTION, daysAgo: 30 }); apply("202", "Nobody", { status: "REJECTED" });
	const settings = await getPage(owner, "applications");
	assert.deepEqual(settings.questions.find((question: any) => question.label === NAME_QUESTION), { label: NAME_QUESTION, count: 1 });
	assert.deepEqual([settings.isOn, settings.total, settings.saved], [false, 2, 0]); assert.doesNotMatch(JSON.stringify(settings), /Newbie|Veteran|a friend|applicant/, "no answers");
	assert.ok(!settings.questions.some((question: any) => question.label === "Rules"));

	assert.match((await getPage(queueAdmin, "applications")).error, /Administrator/); assert.match((await turnOn(queueAdmin)).error, /Administrator/);
	assert.match((await turnOn(owner, [])).error, /Choose the question/);
	await sendEvent("CREATE", { status: "SUBMITTED", request: applications.all[0] }); assert.equal(saved().length, 0, "nothing is saved while it's off");

	assert.match((await turnOn(owner, [NAME_QUESTION, OLD_QUESTION])).message, /names from 2 applications/);
	assert.deepEqual(saved().map(row => [row.userId, row.answer]).sort(), [["200", "Newbie"], ["201", "Veteran 120 Cleric"]]);
	assert.match((await siteAct(owner, { type: "saveApplications", isOn: false })).message, /deleted/); assert.equal(saved().length, 0);
	assert.match((await getLog(owner, "type=blacklist")).map(entry => entry.what).join(), /turned off reading names.*turned on reading names/);
});

test("applications: without the permission, it says so and changes nothing", async () => {
	const { session } = await logIn("1"); await setUpBlacklist(); apply("200", "Newbie");
	const { DiscordAPIError } = await import("discord.js");
	applications.error = new DiscordAPIError({ message: "Missing Permissions", code: 50013 }, 50013, 403, "GET", "x", {});
	assert.match((await getPage(session, "applications")).problem, /Kick Members/); assert.match((await turnOn(session)).error, /Kick Members/); assert.equal(saved().length, 0);
	applications.error = null; await turnOn(session); assert.equal((await getPage(session, "blacklist")).applicationProblem, null);
	applications.error = new Error("500"); await assert.rejects(ApplicationUtils.refresh(new Store(guild)));
	assert.match((await getPage(session, "blacklist")).applicationProblem, /couldn't send/); assert.equal(saved().length, 1, "the names stay");
});

test("applications: someone on the blacklist applies to join", async () => {
	const { session } = await logIn("1"); await setUpBlacklist(); await turnOn(session); await playerForm(REVIEWER, "Thief", { target: "add" }); log.msgs.clear();
	state.gone.add("210"); state.gone.add("211"); state.gone.add("212");
	try {
		await sendEvent("CREATE", { status: "SUBMITTED", request: apply("211", "Friendly", { heardFrom: "Thief" }) }); assert.equal(openQuestions().length, 0, "the other questions don't count");
		const request = apply("210", "thief lvl 70");
		await sendEvent("CREATE", { status: "SUBMITTED", request }); await sendEvent("UPDATE", { status: "SUBMITTED", request }); await ApplicationUtils.refresh(new Store(guild));
		const [asked] = openQuestions(); assert.equal(openQuestions().length, 1, "only asked once");
		assert.match(asked.content, /applied to join.*still waiting/); assert.match(asked.embeds[0].description, /applicant210.*Name on their application: thief lvl 70/s);
		const [match] = (await getPage(session, "blacklist")).matches; assert.deepEqual([match.name, match.tag, match.answer, match.isApplying], ["applicant210", "applicant210", "thief lvl 70", true]);
		assert.match((await press(REVIEWER, asked.components[0].components[0].custom_id, asked)).text(), /applicant210 can't use.*reject it in Discord/);
		// They get in anyway, with a completely different name
		state.gone.delete("210"); request.application_status = "APPROVED"; await sendEvent("UPDATE", { status: "APPROVED", request }); assert.equal(openQuestions().length, 0);
		await join("210"); assert.deepEqual(waiting(1), []);
		// And apply again after leaving
		log.msgs.clear(); await sendEvent("CREATE", { status: "SUBMITTED", request: apply("210", "Somebody") }); assert.match([...log.msgs.values()][0].content, /belongs to \*\*Thief\*\*/);

		// Rejected or withdrawn: nothing left to ask, and the name is deleted
		for (const how of ["rejected", "withdrawn", "missed"]) {
			const other = apply("212", "Thief"); await sendEvent("CREATE", { status: "SUBMITTED", request: other }); assert.equal(openQuestions().length, 1, how);
			other.application_status = "REJECTED";
			if (how === "rejected") await sendEvent("UPDATE", { status: "REJECTED", request: other });
			else if (how === "withdrawn") await sendEvent("DELETE", { id: other.id, user_id: "212" });
			else await ApplicationUtils.refresh(new Store(guild));
			assert.equal(openQuestions().length, 0, how); assert.ok(!saved().some(row => row.userId === "212"), how);
		}
	}
	finally { state.gone.clear(); }
});

test("applications: names of people who are already in the server", async () => {
	const { session } = await logIn("1"); await setUpBlacklist(); await playerForm(REVIEWER, "Thief", { target: "add" }); log.msgs.clear();
	apply("220", "Thief", { status: "APPROVED" }); apply("221", "Crook, 90, Bandit", { status: "APPROVED", question: OLD_QUESTION }); apply("222", "Thief", { status: "APPROVED" }); state.gone.add("222");
	try {
		await turnOn(session, [NAME_QUESTION, OLD_QUESTION]);
		assert.equal(openQuestions().length, 1, "not about someone who left"); assert.match(openQuestions()[0].content, /^Someone in the server/); assert.deepEqual(openQuestions()[0].allowedMentions.roles, [], "no pings for old ones");
		await join("220"); assert.deepEqual(waiting(1), []);

		// A report without a Discord account says who it could be, and approving it asks right away
		await playerForm("10", "Crook"); assert.match(JSON.stringify(find(log, "blacklist-approve").embeds), /Gave this name when they applied.*<@221>/);
		assert.deepEqual((await getPage(session, "blacklist")).reports[0].applicants, ["Name221"]);
		await approve(REVIEWER, find(log, "blacklist-approve").customId); assert.equal(openQuestions().length, 2); await join("221"); assert.deepEqual(waiting(1), []);
		await press(REVIEWER, openQuestions()[1].components[0].components[1].custom_id, openQuestions()[1]); await join("221"); assert.deepEqual(waiting(1), ["221"]);
		assert.doesNotMatch(JSON.stringify(await getPage(session, "members/blacklist")), /221|Bandit|applicant/);
	}
	finally { state.gone.clear(); }
});

test("blacklist: review messages show what they did before, with a link to the website", async () => {
	const { session } = await logIn("1"); await setUpBlacklist(); await turnOn(session).catch(() => null);
	for (const [reason, category] of [["Took the helm", "scammer"], ["Killstealing", "kser"]]) { await playerForm("10", "Thief", { reason }); await approve(REVIEWER, find(log, "blacklist-approve").customId, [category]); }
	const id = String(entries()[0].id), link = `http://localhost:39871/#player-${id}`;
	log.msgs.clear(); apply("240", "x"); await turnOn(session);
	await sendEvent("CREATE", { status: "SUBMITTED", request: apply("241", "Thief") });
	const text = JSON.stringify(openQuestions()[0].embeds); assert.match(text, /Reports about them \(2\).*KSer.*Killstealing.*Scammer.*Took the helm/); assert.ok(text.includes(link));
	await playerForm("11", "Thief", { reason: "Again" }); assert.ok(JSON.stringify(find(log, "blacklist-approve").embeds).includes(link), "reports about someone on the list");
	assert.ok(JSON.stringify((await slash(REVIEWER, "guild-blacklist", "find", { name: "Thief" })).out[0]).includes(link));
	// Someone who was confirmed before
	await press(REVIEWER, openQuestions()[0].components[0].components[0].custom_id, openQuestions()[0]); log.msgs.clear();
	await sendEvent("CREATE", { status: "SUBMITTED", request: apply("241", "Other") }); assert.ok(JSON.stringify([...log.msgs.values()][0]).includes(link));
	// Without the website, there's no link
	const url = process.env.WEBSITE_URL; delete process.env.WEBSITE_URL;
	try { assert.ok(!JSON.stringify((await slash(REVIEWER, "guild-blacklist", "find", { name: "Thief" })).out[0]).includes("Full history")); } finally { process.env.WEBSITE_URL = url; }
});

test("applications: someone with a waiting report applies to join", async () => {
	const { session } = await logIn("1"); await setUpBlacklist(); await turnOn(session);
	await playerForm("10", "Thief", { reason: "Took the helm" }); await playerForm("11", "Thief", { reason: "Again" }); await playerForm("10", "Other", { user: "252" });
	for (const id of ["250", "251", "252", "253"]) state.gone.add(id);
	const sent = () => [...log.msgs.values()];
	try {
		log.msgs.clear(); const request = apply("250", "Thief lvl 70");
		await sendEvent("CREATE", { status: "SUBMITTED", request }); await sendEvent("UPDATE", { status: "SUBMITTED", request }); await ApplicationUtils.refresh(new Store(guild));
		assert.equal(sent().length, 1, "only once"); assert.match(sent()[0].content, /applicant250.*They could be \*\*Thief\*\*, who was reported.*check it before/); assert.equal(sent()[0].allowedMentions.roles.length, 1);
		assert.match(JSON.stringify(sent()[0].embeds), /Waiting reports \(2\).*Took the helm.*Open/);
		// A report that names an account is about that account, not about the name
		log.msgs.clear(); await sendEvent("CREATE", { status: "SUBMITTED", request: apply("251", "Other") }); assert.equal(sent().length, 0);
		await sendEvent("CREATE", { status: "SUBMITTED", request: apply("252", "Innocent") }); assert.match(sent()[0].content, /They could be \*\*Other/);
		log.msgs.clear(); await sendEvent("CREATE", { status: "SUBMITTED", request: apply("253", "Friendly") }); assert.equal(sent().length, 0);
	}
	finally { for (const id of ["250", "251", "252", "253"]) state.gone.delete(id); }
});

test("blacklist: undoing an answer", async () => {
	const { session } = await logIn("1"); await setUpBlacklist(); await playerForm(REVIEWER, "Thief", { target: "add" }); log.msgs.clear();
	member("16").displayName = "Thief"; await join("16"); const asked = openQuestions()[0]; const [same, different] = asked.components[0].components.map((c: any) => c.custom_id ?? c.customId);
	assert.match((await press(REVIEWER, different, asked)).text(), /press Undo/); await join("16"); assert.deepEqual(waiting(1), ["16"]);
	const undo = asked.components[0].components[0]; assert.match(undo.custom_id, /blacklist-undo/);
	assert.match((await press(QUEUE_ADMIN, undo.custom_id, asked)).text(), /Only people who review/);
	assert.match((await press(REVIEWER, undo.custom_id, asked)).text(), /Undone.*Thief/); assert.equal(log.msgs.size, 1, "the same message"); assert.equal(openQuestions().length, 1);
	assert.match(openQuestions()[0].content, /took back the last answer/); assert.deepEqual(waiting(1), ["16"], "keeps the spot");
	assert.match((await press(REVIEWER, undo.custom_id, asked)).text(), /already undone/);
	await press(REVIEWER, same, asked); assert.deepEqual(waiting(1), []); await press(REVIEWER, undo.custom_id, asked); await join("16"); assert.deepEqual(waiting(1), [], "kept out until it's answered");
	// On the website, and after the message was deleted
	const blacklist = () => getPage(session, "blacklist"); const [match] = (await blacklist()).matches; await siteAct(session, { type: "answerMatch", id: match.id, isSame: false });
	assert.deepEqual((await blacklist()).entries[0].others, [{ id: match.id, name: "Thief" }]); log.msgs.clear();
	assert.match((await siteAct(session, { type: "undoMatch", id: match.id })).message, /back in To review/); assert.equal(openQuestions().length, 1, "posted again"); assert.equal((await blacklist()).matches.length, 1);
	const { session: queueAdmin } = await logIn(QUEUE_ADMIN); assert.match((await siteAct(queueAdmin, { type: "undoMatch", id: match.id })).error, /Only people who review/);
	// Too late
	const message = openQuestions()[0]; await press(REVIEWER, message.components[0].components[1].custom_id, message); const late = message.components[0].components[0].custom_id;
	await siteAct(session, { type: "removePlayer", id: (await blacklist()).entries[0].id }); assert.match((await press(REVIEWER, late, message)).text(), /out of date/);
});

test("blacklist: players who were taken off are remembered", async () => {
	const { session } = await logIn("1"); await setUpBlacklist(); await turnOn(session); const blacklist = () => getPage(session, "blacklist");
	await playerForm(REVIEWER, "Thief", { target: "add", user: "260", reason: "Took the helm" }); await siteAct(session, { type: "removePlayer", id: (await blacklist()).entries[0].id });
	const [removed] = (await blacklist()).removed; assert.deepEqual([removed.ign, removed.reason, removed.discord.length], ["Thief", "Took the helm", 1]);
	await join("260"); assert.deepEqual(waiting(1), ["260"], "not kept out");
	const sent = () => [...log.msgs.values()]; log.msgs.clear();
	await sendEvent("CREATE", { status: "SUBMITTED", request: apply("260", "NewName") });
	assert.match(sent()[0].content, /That account belongs to \*\*Thief\*\*, who used to be on the blacklist.*took them off/); assert.deepEqual(sent()[0].allowedMentions.roles, [], "no ping"); assert.match(JSON.stringify(sent()[0].embeds), /Took the helm/);
	log.msgs.clear(); await sendEvent("CREATE", { status: "SUBMITTED", request: apply("261", "thief") }); assert.match(sent()[0].content, /same name as/); assert.equal(openQuestions().length, 0);
	// Forgotten
	assert.match((await press(QUEUE_ADMIN, sent()[0].components[0].components[0].custom_id, sent()[0])).text(), /Only people who review/);
	const note = sent()[0]; await press(REVIEWER, note.components[0].components[0].custom_id, note); assert.equal((await blacklist()).removed.length, 0);
	log.msgs.clear(); await sendEvent("CREATE", { status: "SUBMITTED", request: apply("262", "thief") }); assert.equal(sent().length, 0);
	assert.match((await siteAct(session, { type: "forgetPlayer", id: removed.id })).error, /already been forgotten/);
	// Back on the blacklist, so not "used to be" any more. Taking them off twice works as well.
	for (let i = 0; i < 2; i++) { await playerForm(REVIEWER, "Thief", { target: "add" }); assert.equal((await blacklist()).removed.length, 0); await siteAct(session, { type: "removePlayer", id: (await blacklist()).entries[0].id }); assert.equal((await blacklist()).removed.length, 1); }
	await siteAct(session, { type: "forgetPlayer", id: (await blacklist()).removed[0].id }); assert.equal((await blacklist()).removed.length, 0);
});

test("applications: applying again after being let in, even if Discord uses the same application", async () => {
	const { session } = await logIn("1"); await setUpBlacklist(); await turnOn(session); await playerForm(REVIEWER, "Thief", { target: "add", user: "210" }); await playerForm(REVIEWER, "Crook", { target: "add" }); log.msgs.clear();
	const sent = () => [...log.msgs.values()].map(({ content }) => content);
	const request: any = apply("210", "x"); await sendEvent("CREATE", { status: "SUBMITTED", request }); assert.equal(sent().length, 1);
	const setStatus = async (status: string) => { request.application_status = status; await sendEvent("UPDATE", { status, request }); };
	await setStatus("APPROVED"); await setStatus("APPROVED"); assert.equal(sent().length, 1, "being let in isn't a new application"); log.msgs.clear();
	request.form_responses.find((answer: any) => answer.label === NAME_QUESTION).response = "Crook"; await setStatus("SUBMITTED"); await setStatus("SUBMITTED"); await ApplicationUtils.refresh(new Store(guild));
	assert.equal(sent().length, 2, "once for each player"); assert.ok(sent().some(text => /That account belongs to \*\*Thief/.test(text))); assert.equal(openQuestions().length, 1, "the new name is checked"); assert.deepEqual(saved().map(({ answer }) => answer), ["Crook"]);
	// Missed while the bot was offline, and then an event without the answers
	await setStatus("APPROVED"); log.msgs.clear(); request.application_status = "SUBMITTED"; await sendEvent("UPDATE", { status: "SUBMITTED", request: { ...request, form_responses: null } }); assert.equal(sent().length, 0);
	await ApplicationUtils.refresh(new Store(guild)); assert.equal(sent().length, 1);
});

test("applications: changes while the list is being read", async () => {
	const { session } = await logIn("1"); await setUpBlacklist(); await turnOn(session); await playerForm(REVIEWER, "Thief", { target: "add", user: "210" }); log.msgs.clear(); state.gone.add("211");
	try {
		let refreshing = ApplicationUtils.refresh(new Store(guild)); await sendEvent("CREATE", { status: "SUBMITTED", request: apply("211", "Thief") }); await refreshing;
		assert.equal(openQuestions().length, 1, "a new one isn't taken for a withdrawn one"); assert.equal(saved().length, 1);
		const request: any = apply("210", "x"); await sendEvent("CREATE", { status: "SUBMITTED", request }); const count = log.msgs.size;
		refreshing = ApplicationUtils.refresh(new Store(guild)); await sendEvent("UPDATE", { status: "APPROVED", request: { ...request, application_status: "APPROVED" } }); await refreshing;
		assert.equal(log.msgs.size, count, "an old answer from Discord isn't taken for a new application"); assert.equal(saved().find(({ userId }) => userId === "210").status, "APPROVED");
	}
	finally { state.gone.delete("211"); }
});

test("applications: reads hundreds of old ones, and says when the form has changed", async () => {
	const { session } = await logIn("1"); await setUpBlacklist();
	// Lots of them were reviewed at the same moment
	for (let n = 0; n < 350; n++) apply(String(1000 + n), `Player${n}`, { status: "APPROVED", daysAgo: Math.floor(n / 60) });
	applications.calls = 0; assert.match((await turnOn(session)).message, /350 applications/); assert.ok(applications.calls < 10);
	log.msgs.clear(); for (const u of ["230", "231"]) await sendEvent("CREATE", { status: "SUBMITTED", request: apply(u, "x", { question: "Character name" }) });
	assert.equal([...log.msgs.values()].filter(m => /If the form was changed/.test(m.content)).length, 1, "only once");

	// Deleted names aren't read again
	const { DeleteMyDataCommand } = await import("../src/commands/commands/delete-my-data.command.ts");
	const inter: any = { user: { id: "1000" }, member: member("1000"), guildId: G, store: new Store(guild), promptConfirmOrCancel: async () => true, respond: async () => null, editReply: async () => null, deleteReply: async () => null };
	await (DeleteMyDataCommand as any).delete_my_data(inter);
	await ApplicationUtils.refresh(new Store(guild)); assert.ok(!JSON.stringify(saved().map(({ userId, answer, username }) => ({ userId, answer, username }))).match(/Player0"|applicant1000/));
});
