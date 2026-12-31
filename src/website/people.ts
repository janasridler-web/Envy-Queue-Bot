import type { Guild } from "discord.js";

import { Store } from "../db/store.ts";
import { AwayActivity, MissedType } from "../types/db.types.ts";
import { AwayUtils } from "../utils/away.utils.ts";
import { CallNextUtils } from "../utils/call-next.utils.ts";
import { DurationUtils } from "../utils/duration.utils.ts";
import { HoldUtils } from "../utils/hold.utils.ts";
import { PersonLogUtils } from "../utils/person-log.utils.ts";
import { StatisticsUtils } from "../utils/statistics.utils.ts";
import { ActionError, toUserId } from "./context.ts";
import { Names } from "./state.ts";

const DAY_MS = 24 * 60 * 60_000;
const LIST_LENGTH = 25;
const LOG_LENGTH = 200;

/** People in the server whose username or nickname starts with the text. */
export async function searchPeople(guild: Guild, search: string) {
	const query = (search ?? "").trim().replace(/^@/, "").substring(0, 32);
	if (!query) return { people: [] };
	let found;
	try {
		found = await guild.members.search({ query, limit: 20 });
	}
	catch (error) {
		console.error("Website search failed:", (error as Error).message);
		throw new ActionError("Discord didn't answer the search. Try again in a moment.");
	}
	return {
		people: [...found.values()].filter(member => !member.user.bot)
			.map(member => ({ user: member.id, name: member.displayName, tag: member.user.username })),
	};
}

/** Everything the bot knows about one person. */
export async function getPerson(guild: Guild, sentId: string) {
	const userId = toUserId(sentId);
	buildPerson(guild, userId); // starts looking up any new names
	await Names.settle(1500);
	return buildPerson(guild, userId);
}

function buildPerson(guild: Guild, userId: string) {
	const store = new Store(guild);
	const now = Date.now();
	const { name, tag } = Names.get(guild, userId);
	const members = [...store.dbMembers().values()];
	const missed = StatisticsUtils.getMissed(guild.id, userId);
	const countMissed = (type: MissedType, days = Infinity) =>
		missed.filter(row => row.type === type && now - Number(row.time) < days * DAY_MS).length;
	const { maxHolds, holdIntervalMinutes } = store.dbGuild();
	const hold = HoldUtils.getHold(guild.id, userId);

	return {
		user: userId,
		name,
		tag: tag === userId ? "" : tag,
		callDmsOff: CallNextUtils.areDmsOff(guild.id, userId),
		log: PersonLogUtils.getLatest(guild.id, userId, LOG_LENGTH).map(({ text, otherId, time }) => ({
			what: otherId ? text.replace("{other}", () => Names.get(guild, otherId).name) : text,
			time: Number(time),
		})),
		queues: members.filter(member => member.userId === userId).map(member => ({
			name: store.dbQueues().get(member.queueId).name,
			position: members.filter(other => other.queueId === member.queueId).indexOf(member) + 1,
			wait: Math.max(0, Math.floor((now - Number(member.joinTime)) / 60_000)),
			priority: member.priorityOrder !== null,
			message: member.message ?? "",
		})),
		missedCalls: { week: countMissed(MissedType.Call, 7), total: countMissed(MissedType.Call) },
		missedChecks: { month: countMissed(MissedType.ReadyCheck, 30), total: countMissed(MissedType.ReadyCheck) },
		missed: missed.slice(0, LIST_LENGTH).map(row => ({
			call: row.type === MissedType.Call,
			queues: row.queueNames,
			by: row.calledBy && Names.get(guild, row.calledBy).name,
			time: Number(row.time),
		})),
		holdsUsed: Number(HoldUtils.countRecent(store, userId)),
		maxHolds: Number(maxHolds),
		holdInterval: DurationUtils.format(holdIntervalMinutes),
		hold: hold && {
			covering: Names.get(guild, hold.coveredUserId).name,
			left: Math.max(0, Math.ceil((Number(hold.endsAt) - now) / 60_000)),
		},
		holds: HoldUtils.getHolds(guild.id, userId).slice(0, LIST_LENGTH).map(row => ({
			covering: Names.get(guild, row.coveredUserId).name,
			time: Number(row.startedAt),
		})),
		away: AwayUtils.getAll(guild.id, userId).reverse()
			.map(({ startDate, backDate, activity }) => ({ start: startDate, back: backDate, limited: activity === AwayActivity.Limited })),
	};
}
