import type { Guild } from "discord.js";

import { Store } from "../db/store.ts";
import { QueueEvent } from "../types/db.types.ts";
import { StatisticsUtils } from "../utils/statistics.utils.ts";

const PERIODS = [7, 30, 90];

/** How the queues have been doing. The page works out percentages, and shows times in the viewer's timezone. */
export function getStatistics(guild: Guild, sentDays: string) {
	const days = PERIODS.find(period => String(period) === sentDays) ?? PERIODS[0];
	const events = StatisticsUtils.countEvents(guild.id, BigInt(days));
	const first = StatisticsUtils.getFirstEventTime(guild.id);
	return {
		days,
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
		hours: StatisticsUtils.countJoinsByHour(guild.id, BigInt(days)).map(({ hour, total }) => [Number(hour), Number(total)]),
	};
}
