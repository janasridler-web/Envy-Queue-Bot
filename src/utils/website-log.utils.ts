import type { Snowflake } from "discord.js";
import { and, desc, eq, gt, isNotNull, isNull, lt } from "drizzle-orm";

import { db } from "../db/db.ts";
import { MISSED_TABLE, WEBSITE_LOG_TABLE } from "../db/schema.ts";
import { LogType, MissedType } from "../types/db.types.ts";

const DAY_MS = 24n * 60n * 60_000n;
const KEEP_DAYS = 90n;

/** The change log on the website. */
export namespace WebsiteLogUtils {
	/** `userId` is the admin, or null for the bot. */
	export function add(guildId: Snowflake, userId: Snowflake | null, type: LogType, text: string) {
		const now = BigInt(Date.now());
		db.delete(WEBSITE_LOG_TABLE).where(lt(WEBSITE_LOG_TABLE.time, now - KEEP_DAYS * DAY_MS)).run();
		db.insert(WEBSITE_LOG_TABLE).values({ guildId, userId, type, text, time: now }).run();
	}

	/**
	 * Newest first, together with the people the bot removed. `subjectId` is who an entry is about, for adding their name.
	 * `userId` in the filter is an admin, null for the bot, or undefined for everyone.
	 */
	export function getEntries(guildId: Snowflake, filter: { days: bigint, type?: LogType, userId?: Snowflake | null }) {
		const { days, type, userId } = filter;
		const since = BigInt(Date.now()) - days * DAY_MS;
		const changes = type === LogType.Missed ? [] : db.select().from(WEBSITE_LOG_TABLE)
			.where(and(
				eq(WEBSITE_LOG_TABLE.guildId, guildId),
				gt(WEBSITE_LOG_TABLE.time, since),
				type && eq(WEBSITE_LOG_TABLE.type, type),
				userId === undefined ? undefined : userId === null ? isNull(WEBSITE_LOG_TABLE.userId) : eq(WEBSITE_LOG_TABLE.userId, userId)
			))
			.orderBy(desc(WEBSITE_LOG_TABLE.time), desc(WEBSITE_LOG_TABLE.id)).all()
			.map(({ userId, text, time }) => ({ userId, subjectId: null as Snowflake, text, time }));
		const missed = userId || (type && type !== LogType.Missed) ? [] : db.select().from(MISSED_TABLE)
			.where(and(eq(MISSED_TABLE.guildId, guildId), gt(MISSED_TABLE.time, since)))
			.orderBy(desc(MISSED_TABLE.time)).all()
			.map(({ userId, type, queueNames, time }) => ({
				userId: null as Snowflake,
				subjectId: userId,
				text: `missed ${type === MissedType.Call ? "a call" : "an activity check"} and was removed from ${queueNames}`,
				time,
			}));
		return [...changes, ...missed].sort((a, b) => Number(b.time - a.time));
	}

	/** Everyone who has changed something on the website lately. */
	export function getAdminIds(guildId: Snowflake) {
		return db.selectDistinct({ userId: WEBSITE_LOG_TABLE.userId }).from(WEBSITE_LOG_TABLE)
			.where(and(eq(WEBSITE_LOG_TABLE.guildId, guildId), isNotNull(WEBSITE_LOG_TABLE.userId))).all()
			.map(({ userId }) => userId);
	}
}
