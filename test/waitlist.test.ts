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
const { CLIENT } = await import("../src/client/client.ts");
const { ClientHandler } = await import("../src/handlers/client.handler.ts");
const { COMMANDS } = await import("../src/commands/commands.loader.ts");
const { Store } = await import("../src/db/store.ts");
const { db } = await import("../src/db/db.ts");
const schema = await import("../src/db/schema.ts");
const { DisplayUtils } = await import("../src/utils/display.utils.ts");
const { ScheduleUtils } = await import("../src/utils/schedule.utils.ts");
const { PriorityUtils } = await import("../src/utils/priority.utils.ts");
const { DurationUtils } = await import("../src/utils/duration.utils.ts");
const { WaitlistUtils } = await import("../src/utils/waitlist.utils.ts");
const { CallNextUtils } = await import("../src/utils/call-next.utils.ts");
const { HoldUtils } = await import("../src/utils/hold.utils.ts");

const json = (value: any) => JSON.parse(JSON.stringify(value));
const settle = (ms = 30) => new Promise(resolve => setTimeout(resolve, ms));
let nextId = 5000;
const state = { dmsBlocked: false, privateFails: false, admins: new Set(["1"]), cannotSeeChecks: new Set<string>() };
const privates: any[] = [];

function makeChannel(id: string) {
	const msgs = new Map<string, any>();
	const wrap = (m: any) => ({ ...m, channelId: id, channel, edit: async (p: any) => { Object.assign(msgs.get(m.id), json(p)); }, delete: async () => { msgs.delete(m.id); } });
	const channel: any = {
		id, msgs, guild: null, permissionsFor: () => ({ has: () => true }),
		send: async (p: any) => { const m = { id: String(++nextId), ...(typeof p === "string" ? { content: p } : json(p)) }; msgs.set(m.id, m); return wrap(m); },
		messages: {
			fetch: async (mid: string) => { if (!msgs.has(mid)) throw new Error("404"); return wrap(msgs.get(mid)); },
			edit: async (mid: string, p: any) => { Object.assign(msgs.get(mid), json(p)); },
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
const guild: any = {
	id: G, name: "Envy",
	channels: { cache: new Map(Object.entries(channels)), fetch: async (id: string) => channels[id] ?? null },
	members: { fetch: async (u: string) => member(u), fetchMe: async () => member("0") },
	roles: { fetch: async () => null },
};
main.guild = guild;
(CLIENT.guilds as any).fetch = async () => guild;

function interaction(u: string, kind: string, extra: any) {
	const i: any = {
		type: 3, user: member(u).user, member: member(u), guild, guildId: G, channel: main, channelId: "51", out: [], replied: false, deferred: false, ...extra,
	};
	for (const k of ["isChatInputCommand", "isAutocomplete", "isButton", "isModalSubmit", "isUserSelectMenu"]) i[k] = () => k === kind;
	const push = (p: any) => { const m = typeof p === "string" ? { content: p } : json(p); i.out.push(m); return { ...m, id: String(++nextId), channel: main, fetch: async () => ({ ...m, channel: main }) }; };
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
	customId: id, message: { id: found?.id, flags: { has: () => Boolean(found?.private) }, delete: async () => { main.msgs.delete(found?.id); } },
}));
const onBoard = (u: string, id: string, queueId = 1) => press(u, id, { id: display(queueId).lastMessageId });
const call = (u: string, queueId = 1, channel = "ch-20") => handle(interaction(u, "isModalSubmit", { customId: `call-next:${queueId}`, fields: { getTextInputValue: () => channel } }));
const slash = (u: string, commandName: string, sub: string, opts: any = {}) => {
	const g = (k: string) => opts[k] ?? null;
	return handle(interaction(u, "isChatInputCommand", { commandName, options: { _subcommand: sub, getString: g, getInteger: g, getUser: g, getBoolean: g, getChannel: g } }));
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

test.beforeEach(async () => {
	for (const table of [schema.ACTIVE_CALL_TABLE, schema.ACCEPTED_CALL_TABLE, schema.READY_CHECK_TABLE, schema.HOLD_TABLE, schema.HOLD_REQUEST_TABLE, schema.MEMBER_TABLE, schema.ARCHIVED_MEMBER_TABLE, schema.DISPLAY_TABLE, schema.MISSED_TABLE, schema.SCHEDULE_TABLE, schema.PRIORITIZED_TABLE]) db.delete(table).run();
	db.update(schema.QUEUE_TABLE).set({ readyCheckMinutes: null, readyCheckAttempts: 1n, longQueueSize: null, longQueueWaitMinutes: null, longQueueNote: null }).run();
	db.update(schema.GUILD_TABLE).set({ maxHolds: 0n, holdIntervalMinutes: 1440n, holdMinutes: 30n, readyCheckChannelId: null, logChannelId: null, logScope: null }).run();
	main.msgs.clear(); checks.msgs.clear(); log.msgs.clear(); state.cannotSeeChecks.clear(); dms.clear(); privates.length = 0; state.dmsBlocked = false; state.privateFails = false;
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

test("I need hold: a queued helper is put on hold, others just help", async () => {
	await join("10"); await join("11"); await redraw();
	assert.deepEqual(boardButtons(1), [["Join", "Leave", "Call Next", "Pull"]]);
	await slash("1", "waitlist", "holds", { max_holds: 1 }); await redraw();
	assert.ok(board(1).components[1].components.every((b: any) => b.style === 1), "both are blue");

	const needHold = (u: string, channel = "ch-7") => handle(interaction(u, "isModalSubmit", { customId: "hold-request:1", fields: { getTextInputValue: () => channel } }));
	assert.match(JSON.stringify((await onBoard("30", "hold-request")).modal), /Which channel are you in/);
	assert.match((await needHold("30", "  ")).text(), /Add the channel/); assert.equal(find(main, "hold-answer"), undefined);
	await needHold("30"); let ask = find(main, "hold-answer");
	assert.match(ask.content, /^<@30> needs someone to hold their spot in \*\*Duskmanders/); assert.deepEqual(ask.allowedMentions, { parse: [] });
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
