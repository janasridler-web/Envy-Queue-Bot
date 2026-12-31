import cronstrue from "cronstrue";
import type { Guild, GuildMember, Role, Snowflake } from "discord.js";

import type { DbAdmin, DbPrioritized, DbQueue, DbSchedule } from "../db/schema.ts";
import { Store } from "../db/store.ts";
import { MemberRemovalReason, ScheduleCommand } from "../types/db.types.ts";
import { LOWER_TIMEZONES, TIMEZONES } from "../types/misc.types.ts";
import { AdminUtils } from "../utils/admin.utils.ts";
import { BlacklistUtils } from "../utils/blacklist.utils.ts";
import { MemberUtils } from "../utils/member.utils.ts";
import { toCollection } from "../utils/misc.utils.ts";
import { PriorityUtils } from "../utils/priority.utils.ts";
import { ScheduleUtils } from "../utils/schedule.utils.ts";
import { isPrioritySchedule } from "../utils/schedule-priority.utils.ts";
import { WhitelistUtils } from "../utils/whitelist.utils.ts";
import { type Action, ActionError, type Context, getPostableChannel, record, toId, toUserId } from "./context.ts";
import { findWindows, isActive, isOverlapping, isPositive, type PriorityTimes, type PriorityWindow, toCrons } from "./priority-times.ts";
import { roles, textChannels } from "./settings.ts";
import { Names } from "./state.ts";

type Subject = { subjectId: Snowflake, isRole: boolean };

const COMMANDS: Record<ScheduleCommand, string> = {
	[ScheduleCommand.PrioritizeAdd]: "Give priority",
	[ScheduleCommand.PrioritizeRemove]: "Take priority away",
	[ScheduleCommand.Lock]: "Lock the queue",
	[ScheduleCommand.Unlock]: "Unlock the queue",
	[ScheduleCommand.Clear]: "Clear the queue",
	[ScheduleCommand.Shuffle]: "Shuffle the queue",
	[ScheduleCommand.Show]: "Post the queue again",
	[ScheduleCommand.Pull]: "Pull people",
};

// ====================================================================
//                          What the page shows
// ====================================================================

/** Who has priority, is blocked or allowed, and runs the bot, and what happens on a schedule. */
export async function getAccess(guild: Guild) {
	buildAccess(guild); // starts looking up any new names
	await Names.settle(1500);
	return buildAccess(guild);
}

function buildAccess(guild: Guild) {
	const store = new Store(guild);
	const describe = (row: { id: bigint } & Subject) => ({ id: String(row.id), isRole: row.isRole, subjectId: row.subjectId, ...describeSubject(guild, row) });
	const list = (rows: Iterable<{ id: bigint, queueId: bigint, reason?: string } & Subject>) =>
		[...rows].map(row => ({ ...describe(row), queueId: String(row.queueId), reason: row.reason ?? "" }));
	const windows = getWindows(store);
	const paired = new Set(windows.flatMap(({ add, remove }) => [add.id, remove.id]));
	const isInWindows = (row: DbPrioritized) => row.isScheduled && windows.some(({ add }) => isSameTarget(add, row));

	return {
		roles: roles(guild).slice(1), // without "None"
		commands: Object.entries(COMMANDS),
		timezones: TIMEZONES.map((name, index) => [LOWER_TIMEZONES[index], name.replaceAll("_", " ")]),
		defaultTimezone: process.env.DEFAULT_SCHEDULE_TIMEZONE,
		channels: textChannels("Don't post anything")(guild),
		admins: [...store.dbAdmins().values()].map(describe),
		// Priority at certain times is one entry here, instead of two schedules and an entry that comes and goes
		times: windows.map(({ add, remove, times }) => ({
			...list([add])[0],
			id: `${add.id}-${remove.id}`,
			order: Number(add.priorityOrder),
			times: { ...times, channelId: add.messageChannelId ?? "" },
			isOn: store.dbPrioritized().some(row => isSameTarget(add, row)),
		})),
		priority: [...store.dbPrioritized().values()].filter(row => !isInWindows(row)).sort((a, b) => Number(a.priorityOrder - b.priorityOrder)).map(row => ({
			...list([row])[0],
			order: Number(row.priorityOrder),
			scheduled: row.isScheduled,
		})),
		blacklist: list(store.dbBlacklisted().values()),
		whitelist: list(store.dbWhitelisted().values()),
		schedules: [...store.dbSchedules().values()].filter(row => !paired.has(row.id)).map(row => ({
			id: String(row.id),
			queueId: String(row.queueId),
			command: row.command,
			what: COMMANDS[row.command],
			who: isPrioritySchedule(row.command) ? describeSubject(guild, row).name : "",
			subjectId: row.subjectId,
			isRole: row.isRole,
			order: row.priorityOrder === null ? null : Number(row.priorityOrder),
			cron: row.cron,
			when: describeCron(row.cron),
			timezone: row.timezone ?? process.env.DEFAULT_SCHEDULE_TIMEZONE,
			channelId: row.messageChannelId ?? "",
			reason: row.reason ?? "",
		})),
	};
}

function describeSubject(guild: Guild, { subjectId, isRole }: Subject) {
	if (isRole) return { name: guild.roles.cache.get(subjectId)?.name ?? "Deleted role", tag: "" };
	const { name, tag } = Names.get(guild, subjectId);
	return { name, tag: tag === subjectId ? "" : tag };
}

function describeCron(cron: string) {
	try {
		return cronstrue.toString(cron);
	}
	catch {
		return cron;
	}
}

// ====================================================================
//                              Changing it
// ====================================================================

export const ACCESS_ACTIONS: Record<string, Action> = {
	addPriority,
	savePriority,
	removePriority,
	removeTimes,
	addBlacklist,
	removeBlacklist,
	addWhitelist,
	removeWhitelist,
	addAdmin,
	removeAdmin,
	addSchedule,
	saveSchedule,
	removeSchedule,
};

async function getSubject({ guild, body }: Context): Promise<{ subject: Role | GuildMember, name: string }> {
	if (!body.subjectId) throw new ActionError("Choose a role or person first.");
	const id = toUserId(body.subjectId);
	if (body.isRole) {
		const role = guild.roles.cache.get(id);
		if (!role || id === guild.id) throw new ActionError("That role isn't there any more.");
		return { subject: role, name: `the ${role.name} role` };
	}
	const member = await guild.members.fetch(id).catch(() => null);
	if (!member) throw new ActionError("That person isn't in the server.");
	return { subject: member, name: member.displayName };
}

function getQueues({ store, body }: Context) {
	const ids = Array.isArray(body.queueIds) ? body.queueIds.map(toId) : [];
	const queues = [...store.dbQueues().values()].filter(queue => ids.includes(queue.id));
	if (!queues.length) throw new ActionError("Choose at least one queue.");
	return queues;
}

/** The chosen queues where they aren't on this list yet. */
function withoutExisting(queues: DbQueue[], rows: { some: (fn: (row: { queueId: bigint } & Subject) => boolean) => boolean }, subjectId: Snowflake, name: string) {
	const missing = queues.filter(queue => !rows.some(row => row.queueId === queue.id && row.subjectId === subjectId));
	if (!missing.length) throw new ActionError(`${capitalize(name)} is already on the list for ${queues.length === 1 ? "that queue" : "those queues"}.`);
	return missing;
}

const capitalize = (text: string) => text[0].toUpperCase() + text.substring(1);
const listQueues = (queues: DbQueue[]) => queues.map(queue => queue.name).join(", ");
const getReason = ({ body }: Context) => String(body.reason ?? "").trim().substring(0, 300) || null;

function getOrder({ body }: Context) {
	const order = Number(body.order);
	if (body.order === "" || body.order === null || !Number.isInteger(order) || order < 0 || order > 1000) {
		throw new ActionError("The priority order needs to be a whole number from 0 to 1000.");
	}
	return BigInt(order);
}

function getRow<T>(rows: { get: (id: bigint) => T }, { body }: Context) {
	const row = rows.get(toId(body.id));
	if (!row) throw new ActionError("That isn't there any more.");
	return row;
}

function getRowName({ guild }: Context, row: Subject) {
	const { name } = describeSubject(guild, row);
	return row.isRole ? `the ${name} role` : name;
}

/** Adding it again with the same details, for Undo. */
function getUndo(type: string, row: { queueId: bigint, reason?: string } & Subject, extra = {}) {
	return { type, subjectId: row.subjectId, isRole: row.isRole, queueIds: [String(row.queueId)], reason: row.reason ?? "", ...extra };
}

const isSameTarget = (a: { queueId: bigint } & Subject, b: { queueId: bigint } & Subject) =>
	a.queueId === b.queueId && a.subjectId === b.subjectId && a.isRole === b.isRole;

/** Everyone's priority at certain times, or only for one role or person in one queue. */
function getWindows(store: Store, target?: { queueId: bigint } & Subject) {
	const groups = new Map<string, DbSchedule[]>();
	for (const row of store.dbSchedules().values()) {
		if (!isPrioritySchedule(row.command) || (target && !isSameTarget(row, target))) continue;
		const key = `${row.queueId}:${row.subjectId}:${row.isRole}`;
		groups.set(key, [...(groups.get(key) ?? []), row]);
	}
	return [...groups.values()].flatMap(findWindows);
}

/** Schedules only do something at the moment they're due, so this puts priority right after a change halfway through. */
async function applyTimes(store: Store, queue: DbQueue, subject: Subject) {
	const target = { ...subject, queueId: queue.id };
	const entry = store.dbPrioritized().find(row => isSameTarget(row, target));
	if (entry && !entry.isScheduled) return;
	const windows = getWindows(store, target);
	const current = windows.find(({ times }) => isActive(times))?.add;
	if (current && !entry) {
		await PriorityUtils.applyScheduledPriority(store, queue, current, true, current.reason);
	}
	else if (current) {
		PriorityUtils.updatePrioritized(store, [entry.id], { priorityOrder: current.priorityOrder, reason: current.reason });
	}
	else if (entry) {
		// Another schedule, which isn't a simple time and days, may have added it
		const others = store.dbSchedules().filter(row => row.command === ScheduleCommand.PrioritizeAdd && isSameTarget(row, target));
		if (others.size <= windows.length) await PriorityUtils.applyScheduledPriority(store, queue, { ...subject, priorityOrder: null }, false);
	}
}

/** Undefined means all the time. */
async function readTimes(context: Context): Promise<PriorityTimes & { channelId: Snowflake | null } | undefined> {
	const sent = context.body.times;
	if (!sent) return;
	const days = [0, 1, 2, 3, 4, 5, 6].filter(day => Array.isArray(sent.days) && sent.days.includes(day));
	const isTime = (time: unknown) => typeof time === "string" && /^([01]\d|2[0-3]):[0-5]\d$/.test(time);
	if (!days.length) throw new ActionError("Choose at least one day.");
	if (!isTime(sent.start) || !isTime(sent.end)) throw new ActionError("Fill in when it starts and ends.");
	if (!LOWER_TIMEZONES.includes(sent.timezone)) throw new ActionError("Choose a timezone from the list.");
	if (!Number.isInteger(sent.later) || sent.later < 0 || sent.later > 7) throw new ActionError("Choose which day it ends.");
	const times = { days, start: sent.start, end: sent.end, later: sent.later, timezone: sent.timezone };
	if (!isPositive(times)) throw new ActionError("It needs to end after it starts. If it ends after midnight, choose the next day.");
	if (isOverlapping([times])) throw new ActionError("It would still be on when it starts again. Make it shorter, or choose fewer days.");
	return { ...times, channelId: sent.channelId ? (await getPostableChannel(context, String(sent.channelId))).id : null };
}

/**
 * Gives priority, all the time or at certain times. `replacing` is what's being edited, which goes away.
 * Everything is checked before anything is changed.
 */
async function setPriority(context: Context, queues: DbQueue[], replacing: { entries: DbPrioritized[], windows: PriorityWindow[] } = { entries: [], windows: [] }) {
	const { store } = context;
	const { subject, name } = await getSubject(context);
	const target = { subjectId: subject.id, isRole: Boolean(context.body.isRole) };
	const order = getOrder(context);
	const reason = getReason(context);
	const times = await readTimes(context);

	const oldSchedules = new Set(replacing.windows.flatMap(({ add, remove }) => [add.id, remove.id]));
	const oldEntries = new Set(replacing.entries.map(({ id }) => id));
	for (const queue of queues) {
		const inQueue = { ...target, queueId: queue.id };
		const who = `${capitalize(name)} already has priority in ${queue.name}`;
		const entry = store.dbPrioritized().find(row => isSameTarget(row, inQueue) && !oldEntries.has(row.id));
		const windows = getWindows(store, inQueue).filter(({ add }) => !oldSchedules.has(add.id));
		if (entry && !entry.isScheduled) throw new ActionError(`${who} all the time. Edit or remove that instead.`);
		if (!times && (windows.length || (entry && !replacing.windows.length))) throw new ActionError(`${who} at certain times. Edit or remove that instead.`);
		if (times) {
			if (isOverlapping([times, ...windows.map(window => window.times)])) throw new ActionError(`${who} at some of those times. Choose times that don't touch.`);
			const crons = toCrons(times);
			const isTaken = store.dbSchedules().some(row => isSameTarget(row, inQueue) && !oldSchedules.has(row.id) && row.timezone === times.timezone
				&& row.cron === (row.command === ScheduleCommand.PrioritizeAdd ? crons.add : crons.remove));
			if (isTaken) throw new ActionError(`There's already a schedule for ${name} at one of those times in ${queue.name}. Look under Schedules.`);
		}
	}

	if (oldSchedules.size) ScheduleUtils.deleteSchedules(store.guild.id, [...oldSchedules], store);
	if (oldEntries.size) PriorityUtils.deletePrioritized(store, [...oldEntries]);
	for (const { add } of replacing.windows) await applyTimes(store, store.dbQueues().get(add.queueId), add);

	if (times) {
		const { channelId, timezone } = times;
		const crons = toCrons(times);
		const shared = { guildId: store.guild.id, timezone, messageChannelId: channelId, reason, ...target };
		ScheduleUtils.insertSchedules(store, queues, { ...shared, command: ScheduleCommand.PrioritizeAdd, cron: crons.add, priorityOrder: order });
		ScheduleUtils.insertSchedules(store, queues, { ...shared, command: ScheduleCommand.PrioritizeRemove, cron: crons.remove });
		for (const queue of queues) await applyTimes(store, queue, target);
	}
	else {
		PriorityUtils.insertPrioritized(store, queues, [subject], order, reason);
	}
	return { name, at: times ? " at certain times" : "" };
}

async function addPriority(context: Context) {
	const { store, body } = context;
	const { subject, name } = await getSubject(context);
	const chosen = getQueues(context);
	// Another time for the same role is fine, but it can't have priority all the time twice
	const queues = body.times ? chosen : withoutExisting(chosen, store.dbPrioritized(), subject.id, name);
	const { at } = await setPriority(context, queues);
	record(context, `gave ${name} priority${at} in ${listQueues(queues)}`);
	return { message: `Gave ${name} priority${at} in ${listQueues(queues)}` };
}

/** `id` is an entry, or `windowIds` are times. */
async function savePriority(context: Context) {
	const { store, body } = context;
	if (body.windowIds) {
		const ids = Array.isArray(body.windowIds) ? body.windowIds.map(String) : [];
		const windows = getWindows(store).filter(({ add, remove }) => ids.includes(`${add.id}-${remove.id}`));
		if (!windows.length || windows.length !== new Set(ids).size) throw new ActionError("That isn't there any more.");
		const queues = [...store.dbQueues().values()].filter(queue => windows.some(({ add }) => add.queueId === queue.id));
		if (queues.length !== windows.length) throw new ActionError("Choose one time for each queue.");
		return await replacePriority(context, queues, { entries: [], windows });
	}

	const row = getRow(store.dbPrioritized(), context);
	const queue = store.dbQueues().get(row.queueId);
	const isSameSubject = !body.subjectId || (body.subjectId === row.subjectId && Boolean(body.isRole) === row.isRole);
	if (!isSameSubject || body.times) return await replacePriority(context, [queue], { entries: [row], windows: [] });

	const name = getRowName(context, row);
	PriorityUtils.updatePrioritized(store, [row.id], { priorityOrder: getOrder(context), reason: getReason(context) });
	record(context, `changed the priority of ${name} in ${queue.name}`);
	return { message: `Changed the priority of ${name}` };
}

async function replacePriority(context: Context, queues: DbQueue[], replacing: { entries: DbPrioritized[], windows: PriorityWindow[] }) {
	const { name, at } = await setPriority(context, queues, replacing);
	const text = `the priority of ${name} in ${listQueues(queues)}`;
	record(context, `changed ${text}${at ? `, which is on${at}` : ""}`);
	return { message: `Changed ${text}` };
}

async function removeTimes(context: Context) {
	const { store, body } = context;
	const window = getWindows(store).find(({ add, remove }) => `${add.id}-${remove.id}` === body.id);
	if (!window) throw new ActionError("That isn't there any more.");
	const { add, remove, times } = window;
	const queue = store.dbQueues().get(add.queueId);
	const text = `priority at certain times from ${getRowName(context, add)} in ${queue.name}`;
	ScheduleUtils.deleteSchedules(store.guild.id, [add.id, remove.id], store);
	await applyTimes(store, queue, add);
	record(context, `took ${text}`);
	return {
		message: `Took ${text}`,
		undo: getUndo("addPriority", add, { order: Number(add.priorityOrder), times: { ...times, channelId: add.messageChannelId ?? "" } }),
	};
}

async function removePriority(context: Context) {
	const { store } = context;
	const row = getRow(store.dbPrioritized(), context);
	const text = `priority from ${getRowName(context, row)} in ${store.dbQueues().get(row.queueId).name}`;
	PriorityUtils.deletePrioritized(store, [row.id]);
	record(context, `took ${text}`);
	return {
		message: `Took ${text}`,
		// Undoing this would make priority from a schedule permanent
		undo: row.isScheduled ? undefined : getUndo("addPriority", row, { order: Number(row.priorityOrder) }),
	};
}

async function addBlacklist(context: Context) {
	const { store } = context;
	const { subject, name } = await getSubject(context);
	const queues = withoutExisting(getQueues(context), store.dbBlacklisted(), subject.id, name);

	for (const queue of queues) {
		store.insertBlacklisted({ guildId: store.guild.id, queueId: queue.id, subjectId: subject.id, isRole: Boolean(context.body.isRole), reason: getReason(context) });
	}
	// Who is waiting now is looked up one by one, because Discord doesn't tell the bot everyone who has a role
	const blocked = new Set<Snowflake>();
	const waiting = store.dbMembers().filter(member => queues.some(queue => queue.id === member.queueId));
	for (const userId of new Set(waiting.map(member => member.userId))) {
		if (userId === subject.id || (await store.jsMember(userId))?.roles.cache.has(subject.id)) blocked.add(userId);
	}
	const removed = blocked.size ? await MemberUtils.deleteMembers({
		store, queues, reason: MemberRemovalReason.Kicked, by: { userIds: [...blocked] }, force: true, quiet: true,
	}) : [];

	const count = new Set(removed.map(member => member.userId)).size;
	const text = `${name} from ${listQueues(queues)}${count ? ` and removed ${count === 1 ? "1 person" : `${count} people`} who ${count === 1 ? "was" : "were"} waiting` : ""}`;
	record(context, `blocked ${text}`);
	return { message: `Blocked ${text}` };
}

async function removeBlacklist(context: Context) {
	const { store } = context;
	const row = getRow(store.dbBlacklisted(), context);
	const text = `${getRowName(context, row)} from ${store.dbQueues().get(row.queueId).name}`;
	BlacklistUtils.deleteBlacklisted(store, [row.id]);
	record(context, `stopped blocking ${text}`);
	return { message: `Stopped blocking ${text}`, undo: getUndo("addBlacklist", row) };
}

async function addWhitelist(context: Context) {
	const { store } = context;
	const { subject, name } = await getSubject(context);
	const queues = withoutExisting(getQueues(context), store.dbWhitelisted(), subject.id, name);
	WhitelistUtils.insertWhitelisted(store, queues, [subject], getReason(context));
	record(context, `added ${name} to the whitelist of ${listQueues(queues)}`);
	return { message: `Added ${name} to the whitelist of ${listQueues(queues)}` };
}

async function removeWhitelist(context: Context) {
	const { store } = context;
	const row = getRow(store.dbWhitelisted(), context);
	const text = `${getRowName(context, row)} from the whitelist of ${store.dbQueues().get(row.queueId).name}`;
	WhitelistUtils.deleteWhitelisted(store, [row.id]);
	record(context, `removed ${text}`);
	return { message: `Removed ${text}`, undo: getUndo("addWhitelist", row) };
}

async function addAdmin(context: Context) {
	const { store } = context;
	const { subject, name } = await getSubject(context);
	if (store.dbAdmins().some(admin => admin.subjectId === subject.id)) throw new ActionError(`${capitalize(name)} is already an admin.`);
	AdminUtils.insertAdmins(store, [subject]);
	record(context, `made ${name} an admin of the bot`);
	return { message: `Made ${name} an admin of the bot` };
}

async function removeAdmin(context: Context) {
	const { store, admin } = context;
	const row: DbAdmin = getRow(store.dbAdmins(), context);
	const name = getRowName(context, row);
	const others = { dbAdmins: () => store.dbAdmins().filter(other => other.id !== row.id) } as Store;
	if (!AdminUtils.isAdmin(others, admin)) throw new ActionError("That would lock you out. Ask another admin to do it.");
	AdminUtils.deleteAdmins(store, [row.id]);
	record(context, `removed ${name} as an admin of the bot`);
	return { message: `Removed ${name} as an admin`, undo: { type: "addAdmin", subjectId: row.subjectId, isRole: row.isRole } };
}

// ====================================================================
//                               Schedules
// ====================================================================

async function readSchedule(context: Context) {
	const { body } = context;
	const command = body.command as ScheduleCommand;
	if (!Object.hasOwn(COMMANDS, command)) throw new ActionError("Choose what should happen.");
	const cron = String(body.cron ?? "").trim();
	try {
		ScheduleUtils.validateCron(cron);
	}
	catch {
		throw new ActionError("I can't read that time. Choose at least one day and a time, or check the custom schedule.");
	}
	if (!LOWER_TIMEZONES.includes(body.timezone)) throw new ActionError("Choose a timezone from the list.");
	const messageChannelId = body.channelId ? (await getPostableChannel(context, String(body.channelId))).id : null;

	let who = "";
	const target: Partial<DbSchedule> = {};
	if (isPrioritySchedule(command)) {
		const { subject, name } = await getSubject(context);
		who = command === ScheduleCommand.PrioritizeAdd ? ` to ${name}` : ` from ${name}`;
		Object.assign(target, { subjectId: subject.id, isRole: Boolean(body.isRole) });
		if (command === ScheduleCommand.PrioritizeAdd) target.priorityOrder = getOrder(context);
	}
	return {
		fields: { command, cron, timezone: String(body.timezone), messageChannelId, reason: getReason(context), ...target },
		text: `"${COMMANDS[command]}${who}"`,
	};
}

function isSameSchedule(row: DbSchedule, fields: Partial<DbSchedule>) {
	return row.command === fields.command && row.cron === fields.cron && row.timezone === fields.timezone && row.subjectId === (fields.subjectId ?? "");
}

async function addSchedule(context: Context) {
	const { store } = context;
	const { fields, text } = await readSchedule(context);
	const queues = getQueues(context).filter(queue => !store.dbSchedules().some(row => row.queueId === queue.id && isSameSchedule(row, fields)));
	if (!queues.length) throw new ActionError("That's already scheduled.");
	ScheduleUtils.insertSchedules(store, queues, { guildId: store.guild.id, ...fields });
	record(context, `scheduled ${text} for ${listQueues(queues)}`);
	return { message: `Scheduled ${text} for ${listQueues(queues)}` };
}

async function saveSchedule(context: Context) {
	const { store } = context;
	const row = getRow(store.dbSchedules(), context);
	const { fields, text } = await readSchedule(context);
	ScheduleUtils.updateSchedules(store, toCollection<bigint, DbSchedule>("id", [row]), fields);
	record(context, `changed the schedule ${text} for ${store.dbQueues().get(row.queueId).name}`);
	return { message: `Changed the schedule ${text}` };
}

async function removeSchedule(context: Context) {
	const { store } = context;
	const row = getRow(store.dbSchedules(), context);
	const who = isPrioritySchedule(row.command) ? ` for ${getRowName(context, row)}` : "";
	const text = `the schedule "${COMMANDS[row.command]}"${who} in ${store.dbQueues().get(row.queueId).name}`;
	ScheduleUtils.deleteSchedules(store.guild.id, [row.id], store);
	record(context, `deleted ${text}`);
	return {
		message: `Deleted ${text}`,
		undo: getUndo("addSchedule", row, {
			command: row.command,
			cron: row.cron,
			timezone: row.timezone ?? process.env.DEFAULT_SCHEDULE_TIMEZONE,
			channelId: row.messageChannelId ?? "",
			order: row.priorityOrder === null ? null : Number(row.priorityOrder),
		}),
	};
}
