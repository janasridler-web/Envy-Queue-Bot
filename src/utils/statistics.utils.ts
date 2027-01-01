import { bold, type Snowflake, userMention } from "discord.js";
import { and, count, desc, eq, gt, inArray, lt, max, min, sql } from "drizzle-orm";

import { db } from "../db/db.ts";
import { ARCHIVED_MEMBER_TABLE, type DbQueue, MISSED_TABLE, QUEUE_EVENT_TABLE } from "../db/schema.ts";
import type { Store } from "../db/store.ts";
import { MissedType, QueueEvent } from "../types/db.types.ts";
import { LoggingUtils } from "./message-utils/logging.utils.ts";
import { escapeMarkdown } from "./string.utils.ts";

const MINUTE_MS = 60_000n;
const HOUR_MS = 60n * MINUTE_MS;
const DAY_MS = 24n * HOUR_MS;

/** A permanent record of unanswered calls and ready checks, and what happened in each queue lately. */
export namespace StatisticsUtils {
	export const KEEP_EVENT_DAYS = 90n;

	// For the lists of who misses the most, in /afk statistics and on the website
	export const TOP = 15;
	export const TOP_CALL_DAYS = 7n;
	export const TOP_CHECK_DAYS = 30n;

	/** `joinTime` is when they joined the queue, for people who are going to a party. */
	export function recordEvent(queue: DbQueue, type: QueueEvent, joinTime?: bigint) {
		const now = BigInt(Date.now());
		db.delete(QUEUE_EVENT_TABLE).where(lt(QUEUE_EVENT_TABLE.time, now - KEEP_EVENT_DAYS * DAY_MS)).run();
		db.insert(QUEUE_EVENT_TABLE).values({
			guildId: queue.guildId,
			queueId: queue.id,
			type,
			waitMinutes: joinTime === undefined ? null : (now - joinTime) / MINUTE_MS,
			time: now,
		}).run();
	}

	/** How often each thing happened in each queue, and how long people waited in total. */
	export function countEvents(guildId: Snowflake, days: bigint) {
		return db.select({
			queueId: QUEUE_EVENT_TABLE.queueId,
			type: QUEUE_EVENT_TABLE.type,
			total: count(),
			waitMinutes: sql<bigint>`TOTAL(${QUEUE_EVENT_TABLE.waitMinutes})`,
		})
			.from(QUEUE_EVENT_TABLE)
			.where(and(eq(QUEUE_EVENT_TABLE.guildId, guildId), gt(QUEUE_EVENT_TABLE.time, BigInt(Date.now()) - days * DAY_MS)))
			.groupBy(QUEUE_EVENT_TABLE.queueId, QUEUE_EVENT_TABLE.type).all();
	}

	/** How many people joined in each hour. Hours are counted from 1970, so the page can show them in the viewer's timezone. */
	export function countJoinsByHour(guildId: Snowflake, days: bigint, queueId?: bigint) {
		const hour = sql<bigint>`${QUEUE_EVENT_TABLE.time} / ${HOUR_MS}`;
		return db.select({ hour, total: count() })
			.from(QUEUE_EVENT_TABLE)
			.where(and(
				eq(QUEUE_EVENT_TABLE.guildId, guildId),
				queueId === undefined ? undefined : eq(QUEUE_EVENT_TABLE.queueId, queueId),
				eq(QUEUE_EVENT_TABLE.type, QueueEvent.Joined),
				gt(QUEUE_EVENT_TABLE.time, BigInt(Date.now()) - days * DAY_MS)
			))
			.groupBy(sql`1`).all();
	}

	/** How long people waited before going to a party, by the hour they joined the queue. Hours are counted from 1970. */
	export function getWaitsByHour(guildId: Snowflake, days: bigint, queueId?: bigint) {
		const hour = sql<bigint>`(${QUEUE_EVENT_TABLE.time} - ${QUEUE_EVENT_TABLE.waitMinutes} * ${MINUTE_MS}) / ${HOUR_MS}`;
		return db.select({ hour, waitMinutes: sql<bigint>`TOTAL(${QUEUE_EVENT_TABLE.waitMinutes})`, total: count() })
			.from(QUEUE_EVENT_TABLE)
			.where(and(
				eq(QUEUE_EVENT_TABLE.guildId, guildId),
				queueId === undefined ? undefined : eq(QUEUE_EVENT_TABLE.queueId, queueId),
				eq(QUEUE_EVENT_TABLE.type, QueueEvent.Accepted),
				gt(QUEUE_EVENT_TABLE.time, BigInt(Date.now()) - days * DAY_MS)
			))
			.groupBy(sql`1`).all();
	}

	export function getFirstEventTime(guildId: Snowflake) {
		return db.select({ time: min(QUEUE_EVENT_TABLE.time) }).from(QUEUE_EVENT_TABLE).where(eq(QUEUE_EVENT_TABLE.guildId, guildId)).get().time;
	}

	/** Everything someone didn't answer, newest first. */
	export function getMissed(guildId: Snowflake, userId: Snowflake) {
		return db.select().from(MISSED_TABLE)
			.where(and(eq(MISSED_TABLE.guildId, guildId), eq(MISSED_TABLE.userId, userId)))
			.orderBy(desc(MISSED_TABLE.time)).all();
	}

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
