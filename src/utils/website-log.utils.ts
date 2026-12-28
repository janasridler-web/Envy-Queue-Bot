import type { Snowflake } from "discord.js";
import { and, desc, eq, lt } from "drizzle-orm";

import { db } from "../db/db.ts";
import { MISSED_TABLE, WEBSITE_LOG_TABLE } from "../db/schema.ts";
import { MissedType } from "../types/db.types.ts";

const KEEP_MS = 90n * 24n * 60n * 60_000n;

/** The change log on the website. */
export namespace WebsiteLogUtils {
	/** `userId` is the admin, or null for the bot. */
	export function add(guildId: Snowflake, userId: Snowflake | null, text: string) {
		const now = BigInt(Date.now());
		db.delete(WEBSITE_LOG_TABLE).where(lt(WEBSITE_LOG_TABLE.time, now - KEEP_MS)).run();
		db.insert(WEBSITE_LOG_TABLE).values({ guildId, userId, text, time: now }).run();
	}

	/** Newest first, together with the people the bot removed. `subjectId` is who an entry is about, for adding their name. */
	export function getLatest(guildId: Snowflake, limit: number) {
		const changes = db.select().from(WEBSITE_LOG_TABLE).where(eq(WEBSITE_LOG_TABLE.guildId, guildId))
			.orderBy(desc(WEBSITE_LOG_TABLE.time), desc(WEBSITE_LOG_TABLE.id)).limit(limit).all()
			.map(({ userId, text, time }) => ({ userId, subjectId: null as Snowflake, text, time }));
		const missed = db.select().from(MISSED_TABLE).where(and(eq(MISSED_TABLE.guildId, guildId)))
			.orderBy(desc(MISSED_TABLE.time)).limit(limit).all()
			.map(({ userId, type, queueNames, time }) => ({
				userId: null as Snowflake,
				subjectId: userId,
				text: `missed ${type === MissedType.Call ? "a call" : "an activity check"} and was removed from ${queueNames}`,
				time,
			}));
		return [...changes, ...missed].sort((a, b) => Number(b.time - a.time)).slice(0, limit);
	}
}
