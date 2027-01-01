import type { Guild, Snowflake } from "discord.js";

import { Store } from "../db/store.ts";
import { QueueEvent } from "../types/db.types.ts";
import { StatisticsUtils } from "../utils/statistics.utils.ts";
import { Names } from "./state.ts";

const { TOP, TOP_CALL_DAYS, TOP_CHECK_DAYS } = StatisticsUtils;

const PERIODS = [7, 30, 90];

/** How the queues have been doing. The page works out percentages, and shows times in the viewer's timezone. */
export async function getStatistics(guild: Guild, params: URLSearchParams) {
	buildStatistics(guild, params); // starts looking up any new names
	await Names.settle(1500);
	return buildStatistics(guild, params);
}

const readDays = (params: URLSearchParams) => PERIODS.find(period => String(period) === params.get("days")) ?? PERIODS[0];

/** For the two grids. `queue` in the address shows one queue only. */
function getHours(guild: Guild, params: URLSearchParams) {
	const days = BigInt(readDays(params));
	const queue = [...new Store(guild).dbQueues().values()].find(({ id }) => String(id) === params.get("queue"));
	return {
		queue: queue ? String(queue.id) : null,
		waits: StatisticsUtils.getWaitsByHour(guild.id, days, queue?.id).map(({ hour, waitMinutes, total }) => [Number(hour), Number(waitMinutes), Number(total)]),
		hours: StatisticsUtils.countJoinsByHour(guild.id, days, queue?.id).map(({ hour, total }) => [Number(hour), Number(total)]),
	};
}

/** The page for members. It must never have names or anything else only admins should see. */
export function getTimes(guild: Guild, params: URLSearchParams) {
	const first = StatisticsUtils.getFirstEventTime(guild.id);
	return {
		server: guild.name,
		days: readDays(params),
		since: first && Number(first),
		queues: [...new Store(guild).dbQueues().values()].map(({ id, name }) => ({ id: String(id), name })),
		...getHours(guild, params),
	};
}

function buildStatistics(guild: Guild, params: URLSearchParams) {
	const days = readDays(params);
	const events = StatisticsUtils.countEvents(guild.id, BigInt(days));
	const first = StatisticsUtils.getFirstEventTime(guild.id);
	const describe = (userId: Snowflake) => ({ user: userId, name: Names.get(guild, userId).name });
	return {
		days,
		// The same lists as /afk statistics, which have their own periods
		missedCalls: {
			days: Number(TOP_CALL_DAYS),
			people: StatisticsUtils.getTopMissedCalls(guild.id, TOP, TOP_CALL_DAYS)
				.map(({ userId, recent, total }) => ({ ...describe(userId), recent: Number(recent), total: Number(total) })),
		},
		missedChecks: {
			days: Number(TOP_CHECK_DAYS),
			people: StatisticsUtils.getTopMissedChecks(guild.id, TOP, TOP_CHECK_DAYS)
				.map(({ userId, total }) => ({ ...describe(userId), total: Number(total) })),
		},
		since: first && Number(first),
		queues: [...new Store(guild).dbQueues().values()].map(queue => {
			const find = (type: QueueEvent) => events.find(event => event.queueId === queue.id && event.type === type);
			const count = (type: QueueEvent) => Number(find(type)?.total ?? 0);
			return {
				id: String(queue.id),
				name: queue.name,
				joined: count(QueueEvent.Joined),
				accepted: count(QueueEvent.Accepted),
				declined: count(QueueEvent.Declined),
				missed: count(QueueEvent.Missed),
				waited: Number(find(QueueEvent.Accepted)?.waitMinutes ?? 0),
			};
		}),
		...getHours(guild, params),
	};
}
