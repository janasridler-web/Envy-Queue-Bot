import type { Guild, Snowflake } from "discord.js";

import { LogType } from "../types/db.types.ts";
import { WebsiteLogUtils } from "../utils/website-log.utils.ts";
import { Names } from "./state.ts";

const PERIODS = [1, 7, 30, 90];
const PAGE_LENGTH = 100;
const BOT = "bot";

/** The change log. Everything is filtered here, because the page only gets the newest entries. */
export async function getLog(guild: Guild, params: URLSearchParams) {
	buildLog(guild, params); // starts looking up any new names
	await Names.settle(1500);
	return buildLog(guild, params);
}

function buildLog(guild: Guild, params: URLSearchParams) {
	const days = PERIODS.find(period => String(period) === params.get("days")) ?? PERIODS.at(-1);
	const type = Object.values(LogType).find(value => value === params.get("type"));
	const who = params.get("who");
	const search = (params.get("search") ?? "").trim().toLowerCase().substring(0, 100);
	const pages = Math.min(Math.max(Math.floor(Number(params.get("pages"))) || 1, 1), 50);

	const describe = ({ userId, subjectId, text, time }: { userId: Snowflake, subjectId: Snowflake, text: string, time: bigint }) => ({
		who: userId ? Names.get(guild, userId).name : "Queue Bot",
		what: subjectId ? `${Names.get(guild, subjectId).name} ${text}` : text,
		time: Number(time),
	});
	const entries = WebsiteLogUtils.getEntries(guild.id, { days: BigInt(days), type, userId: who ? (who === BOT ? null : who) : undefined });
	// Names are only looked up for what's shown, or for everything when searching
	const found = search ? entries.map(describe).filter(entry => `${entry.who} ${entry.what}`.toLowerCase().includes(search)) : null;
	const shown = pages * PAGE_LENGTH;
	return {
		total: (found ?? entries).length,
		entries: found ? found.slice(0, shown) : entries.slice(0, shown).map(describe),
		admins: WebsiteLogUtils.getAdminIds(guild.id).map(id => [id, Names.get(guild, id).name])
			.sort(([, a], [, b]) => a.localeCompare(b)),
	};
}
