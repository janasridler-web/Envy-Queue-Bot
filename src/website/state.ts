import { type Guild, type GuildMember, type Snowflake } from "discord.js";
import { and, eq, gt } from "drizzle-orm";

import { db } from "../db/db.ts";
import { ACCEPTED_CALL_TABLE, AWAY_TABLE, type DbQueue } from "../db/schema.ts";
import { Store } from "../db/store.ts";
import { AwayActivity, MissedType } from "../types/db.types.ts";
import { AwayDateUtils } from "../utils/away-date.utils.ts";
import { CallNextUtils } from "../utils/call-next.utils.ts";
import { HoldUtils } from "../utils/hold.utils.ts";
import { LongQueueUtils } from "../utils/long-queue.utils.ts";
import { RestoreUtils } from "../utils/restore.utils.ts";
import { WebsiteLogUtils } from "../utils/website-log.utils.ts";
import { AWAY_SETTINGS, BOT_SETTINGS, describeSettings, QUEUE_SETTINGS, readSettings, textChannels } from "./settings.ts";

const NAME_MS = 10 * 60_000;
const LOG_LENGTH = 100;

/** Names are looked up in the background, so a long queue doesn't hold up the page. */
export namespace Names {
	const known = new Map<string, { name: string, tag: string, time: number }>();
	const loading = new Map<string, Promise<void>>();

	export function get(guild: Guild, userId: Snowflake) {
		const key = `${guild.id}:${userId}`;
		const entry = known.get(key);
		if ((!entry || Date.now() - entry.time > NAME_MS) && !loading.has(key)) {
			loading.set(key, guild.members.fetch(userId)
				.then(member => known.set(key, { name: member.displayName, tag: member.user.username, time: Date.now() }))
				// Left the server, or Discord didn't answer. Tried again later.
				.catch(() => known.set(key, { name: entry?.name ?? "Unknown person", tag: entry?.tag ?? userId, time: Date.now() }))
				.then(() => { loading.delete(key); }));
		}
		return entry ?? { name: "Loading...", tag: "", time: 0 };
	}

	/** Waits for names that are being looked up, but not for long. */
	export async function settle(ms: number) {
		await Promise.race([Promise.all(loading.values()), new Promise(resolve => setTimeout(resolve, ms))]);
	}
}

/** Everyone's absences, for the calendar. Dates are YYYY-MM-DD, and `back` is the first day they're around again. */
export async function getAway(guild: Guild) {
	const build = () => ({
		today: AwayDateUtils.today(),
		fields: describeSettings(AWAY_SETTINGS, guild),
		settings: readSettings(AWAY_SETTINGS, new Store(guild).dbGuild()),
		entries: db.select().from(AWAY_TABLE).where(eq(AWAY_TABLE.guildId, guild.id)).orderBy(AWAY_TABLE.startDate, AWAY_TABLE.id).all()
			.map(({ id, userId, username, startDate, backDate, activity }) => {
				const { name, tag } = Names.get(guild, userId);
				const found = tag && tag !== userId; // otherwise they've left the server, or their name is still loading
				return {
					id: String(id),
					user: userId,
					name: found ? name : username,
					tag: found ? tag : username,
					start: startDate,
					back: backDate,
					limited: activity === AwayActivity.Limited,
				};
			}),
	});
	build(); // starts looking up any new names
	await Names.settle(1500);
	return build();
}

export async function getState(guild: Guild, viewer: GuildMember, guilds: { id: Snowflake, name: string }[]) {
	buildState(guild, viewer, guilds); // starts looking up any new names
	await Names.settle(1500);
	return buildState(guild, viewer, guilds);
}

function buildState(guild: Guild, viewer: GuildMember, guilds: { id: Snowflake, name: string }[]) {
	const store = new Store(guild);
	const now = Date.now();
	const minutesSince = (time: bigint) => Math.max(0, Math.floor((now - Number(time)) / 60_000));
	const members = [...store.dbMembers().values()];
	const removed = RestoreUtils.getRemoved(store);
	const accepted = db.select().from(ACCEPTED_CALL_TABLE)
		.where(and(eq(ACCEPTED_CALL_TABLE.guildId, guild.id), gt(ACCEPTED_CALL_TABLE.expiresAt, BigInt(now)))).all();

	function describeQueue(queue: DbQueue) {
		const call = CallNextUtils.getActiveCall(guild.id, queue.id);
		const next = call ? undefined : CallNextUtils.findNext(store, queue, viewer).member;
		return {
			id: String(queue.id),
			name: queue.name,
			color: queue.color,
			locked: queue.lockToggle,
			size: Number(queue.size ?? 0),
			long: LongQueueUtils.isLong(store, queue),
			next: next && { id: String(next.id), name: Names.get(guild, next.userId).name },
			call: call && {
				memberId: String(call.memberId),
				name: Names.get(guild, call.userId).name,
				channel: call.gameChannel,
				expires: Number(call.expiresAt),
			},
			people: members.filter(member => member.queueId === queue.id).map(member => {
				const hold = HoldUtils.getHold(guild.id, member.userId);
				const { name, tag } = Names.get(guild, member.userId);
				return {
					id: String(member.id),
					user: member.userId,
					name,
					tag,
					wait: minutesSince(member.joinTime),
					message: member.message ?? "",
					priority: member.priorityOrder !== null,
					holding: hold && Names.get(guild, hold.coveredUserId).name,
					holdLeft: hold && Math.max(0, Math.ceil((Number(hold.endsAt) - now) / 60_000)),
				};
			}),
			onTheWay: accepted.filter(row => row.queueId === queue.id).map(row => ({
				id: String(row.id),
				user: row.userId,
				name: Names.get(guild, row.userId).name,
				channel: row.gameChannel,
			})),
			removed: removed.filter(row => row.queueId === queue.id).map(row => ({
				id: String(row.id),
				user: row.userId,
				name: Names.get(guild, row.userId).name,
				why: row.missed === MissedType.Call ? "Missed a call" : "Missed an activity check",
				ago: minutesSince(row.archivedTime),
				rejoined: members.some(member => member.queueId === row.queueId && member.userId === row.userId),
			})),
			settings: readSettings(QUEUE_SETTINGS, queue),
		};
	}

	return {
		me: viewer.displayName,
		guild: { id: guild.id, name: guild.name },
		guilds: guilds.map(({ id, name }) => ({ id, name })),
		queues: [...store.dbQueues().values()].map(describeQueue),
		waiting: new Set(members.map(member => member.userId)).size,
		log: WebsiteLogUtils.getLatest(guild.id, LOG_LENGTH).map(({ userId, subjectId, text, time }) => ({
			who: userId ? Names.get(guild, userId).name : "Queue Bot",
			what: subjectId ? `${Names.get(guild, subjectId).name} ${text}` : text,
			time: Number(time),
		})),
		queueFields: describeSettings(QUEUE_SETTINGS, guild),
		botFields: describeSettings(BOT_SETTINGS, guild),
		botSettings: readSettings(BOT_SETTINGS, store.dbGuild()),
		holdMinutes: Number(store.dbGuild().holdMinutes),
		channels: textChannels("Don't show it yet")(guild),
	};
}
