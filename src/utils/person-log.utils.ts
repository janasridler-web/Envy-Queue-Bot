import type { Snowflake } from "discord.js";
import { and, desc, eq, gt, lte } from "drizzle-orm";

import { db } from "../db/db.ts";
import { PERSON_LOG_TABLE, WEBSITE_LOG_TABLE } from "../db/schema.ts";
import type { Store } from "../db/store.ts";

const KEEP_MS = 24n * 60n * 60_000n;

/** What each person did with the bot in the last 24 hours, and what happened to them. Admins see it on the website. */
export namespace PersonLogUtils {
	/** `{other}` in the text is replaced with the current name of `otherId`. */
	export function add(guildId: Snowflake, userId: Snowflake, text: string, otherId?: Snowflake) {
		db.insert(PERSON_LOG_TABLE).values({ guildId, userId, text, otherId, time: BigInt(Date.now()) }).run();
	}

	/** Says who did it, if that was someone else. `Store` knows who is using the bot, unless the bot is doing something by itself. */
	export function addWithActor(store: Store, userId: Snowflake, text: string) {
		const { actorId } = store;
		if (actorId && actorId !== userId) add(store.guild.id, userId, `${text} by {other}`, actorId);
		else add(store.guild.id, userId, text);
	}

	/** Newest first, together with what they changed on the website. */
	export function getLatest(guildId: Snowflake, userId: Snowflake, limit: number) {
		const since = BigInt(Date.now()) - KEEP_MS;
		const actions = db.select().from(PERSON_LOG_TABLE)
			.where(and(eq(PERSON_LOG_TABLE.guildId, guildId), eq(PERSON_LOG_TABLE.userId, userId), gt(PERSON_LOG_TABLE.time, since)))
			.orderBy(desc(PERSON_LOG_TABLE.time), desc(PERSON_LOG_TABLE.id)).limit(limit).all()
			.map(({ text, otherId, time }) => ({ text, otherId, time }));
		const changes = db.select().from(WEBSITE_LOG_TABLE)
			.where(and(eq(WEBSITE_LOG_TABLE.guildId, guildId), eq(WEBSITE_LOG_TABLE.userId, userId), gt(WEBSITE_LOG_TABLE.time, since)))
			.orderBy(desc(WEBSITE_LOG_TABLE.time), desc(WEBSITE_LOG_TABLE.id)).limit(limit).all()
			.map(({ text, time }) => ({ text: `On the website: ${text}`, otherId: null as Snowflake, time }));
		return [...actions, ...changes].sort((a, b) => Number(b.time - a.time)).slice(0, limit);
	}

	/** Called on a timer. */
	export async function deleteOld() {
		db.delete(PERSON_LOG_TABLE).where(lte(PERSON_LOG_TABLE.time, BigInt(Date.now()) - KEEP_MS)).run();
	}
}
