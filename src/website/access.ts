import cronstrue from "cronstrue";
import type { Guild, GuildMember, Role, Snowflake } from "discord.js";

import type { DbAdmin, DbQueue, DbSchedule } from "../db/schema.ts";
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

	return {
		roles: roles(guild).slice(1), // without "None"
		commands: Object.entries(COMMANDS),
		timezones: TIMEZONES.map((name, index) => [LOWER_TIMEZONES[index], name.replaceAll("_", " ")]),
		defaultTimezone: process.env.DEFAULT_SCHEDULE_TIMEZONE,
		channels: textChannels("Don't post anything")(guild),
		admins: [...store.dbAdmins().values()].map(describe),
		priority: [...store.dbPrioritized().values()].sort((a, b) => Number(a.priorityOrder - b.priorityOrder)).map(row => ({
			...list([row])[0],
			order: Number(row.priorityOrder),
			scheduled: row.isScheduled,
		})),
		blacklist: list(store.dbBlacklisted().values()),
		whitelist: list(store.dbWhitelisted().values()),
		schedules: [...store.dbSchedules().values()].map(row => ({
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

async function addPriority(context: Context) {
	const { store } = context;
	const { subject, name } = await getSubject(context);
	const order = getOrder(context);
	const queues = withoutExisting(getQueues(context), store.dbPrioritized(), subject.id, name);
	PriorityUtils.insertPrioritized(store, queues, [subject], order, getReason(context));
	record(context, `gave ${name} priority in ${listQueues(queues)}`);
	return { message: `Gave ${name} priority in ${listQueues(queues)}` };
}

async function savePriority(context: Context) {
	const { store } = context;
	const row = getRow(store.dbPrioritized(), context);
	const name = getRowName(context, row);
	PriorityUtils.updatePrioritized(store, [row.id], { priorityOrder: getOrder(context), reason: getReason(context) });
	record(context, `changed the priority of ${name} in ${store.dbQueues().get(row.queueId).name}`);
	return { message: `Changed the priority of ${name}` };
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
