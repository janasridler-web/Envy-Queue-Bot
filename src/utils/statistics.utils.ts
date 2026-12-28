import { bold, type Snowflake, userMention } from "discord.js";
import { and, count, desc, eq, gt, inArray, max, sql } from "drizzle-orm";

import { db } from "../db/db.ts";
import { ARCHIVED_MEMBER_TABLE, type DbQueue, MISSED_TABLE } from "../db/schema.ts";
import type { Store } from "../db/store.ts";
import { MissedType } from "../types/db.types.ts";
import { LoggingUtils } from "./message-utils/logging.utils.ts";
import { escapeMarkdown } from "./string.utils.ts";

const DAY_MS = 24n * 60n * 60_000n;

/** A permanent record of unanswered calls and ready checks. */
export namespace StatisticsUtils {
	export async function recordMissed(store: Store, type: MissedType, userId: Snowflake, queues: DbQueue[], calledBy?: Snowflake) {
		const queueNames = queues.map(queue => queue.name).join(", ");
		db.insert(MISSED_TABLE).values({ guildId: store.guild.id, userId, type, queueNames, calledBy, time: BigInt(Date.now()) }).run();
		db.update(ARCHIVED_MEMBER_TABLE).set({ missed: type }).where(and(
			eq(ARCHIVED_MEMBER_TABLE.guildId, store.guild.id),
			eq(ARCHIVED_MEMBER_TABLE.userId, userId),
			inArray(ARCHIVED_MEMBER_TABLE.queueId, queues.map(queue => queue.id))
		)).run();

		const names = bold(escapeMarkdown(queueNames));
		await LoggingUtils.log(store, true, type === MissedType.Call
			? `${userMention(userId)} didn't answer a call for ${names} from ${userMention(calledBy)} and was removed.`
			: `${userMention(userId)} didn't answer a ready check and was removed from ${names}.`
		).catch(() => null);
	}

	/** Most missed calls of all time, with how many of them were recent. */
	export function getTopMissedCalls(guildId: Snowflake, limit: number, recentDays: bigint) {
		const since = BigInt(Date.now()) - recentDays * DAY_MS;
		const total = count();
		return db.select({
			userId: MISSED_TABLE.userId,
			total,
			recent: sql<bigint>`SUM(CASE WHEN ${MISSED_TABLE.time} > ${since} THEN 1 ELSE 0 END)`,
		})
			.from(MISSED_TABLE)
			.where(and(eq(MISSED_TABLE.guildId, guildId), eq(MISSED_TABLE.type, MissedType.Call)))
			.groupBy(MISSED_TABLE.userId)
			.orderBy(desc(total), desc(max(MISSED_TABLE.time)))
			.limit(limit).all();
	}

	/** Most missed ready checks in the last few days. */
	export function getTopMissedChecks(guildId: Snowflake, limit: number, days: bigint) {
		const total = count();
		return db.select({ userId: MISSED_TABLE.userId, total })
			.from(MISSED_TABLE)
			.where(and(
				eq(MISSED_TABLE.guildId, guildId),
				eq(MISSED_TABLE.type, MissedType.ReadyCheck),
				gt(MISSED_TABLE.time, BigInt(Date.now()) - days * DAY_MS)
			))
			.groupBy(MISSED_TABLE.userId)
			.orderBy(desc(total), desc(max(MISSED_TABLE.time)))
			.limit(limit).all();
	}
}
