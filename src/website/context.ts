import { type Guild, type GuildMember, type GuildTextBasedChannel, PermissionFlagsBits, type Snowflake } from "discord.js";

import type { Store } from "../db/store.ts";
import { LogType } from "../types/db.types.ts";
import { LoggingUtils } from "../utils/message-utils/logging.utils.ts";
import { escapeMarkdown } from "../utils/string.utils.ts";
import { WebsiteLogUtils } from "../utils/website-log.utils.ts";

/** A problem to show to the admin. */
export class ActionError extends Error {
}

export interface ActionResult {
	message: string;
	// sent back as a new action if they press Undo
	undo?: Record<string, unknown>;
}

export interface Context {
	guild: Guild;
	store: Store;
	admin: GuildMember;
	body: Record<string, any>;
}

export type Action = (context: Context) => Promise<ActionResult>;

/** Which filter in the change log each action belongs to. Anything else is a setting. */
const LOG_TYPES: Record<string, LogType> = {
	...Object.fromEntries(["call", "cancelCall", "putBack"].map(type => [type, LogType.Calls])),
	...Object.fromEntries(["move", "remove", "restore", "endHold", "extendHold"].map(type => [type, LogType.People])),
	...Object.fromEntries(["saveBlacklistSettings", "postReportForm"].map(type => [type, LogType.Blacklist])),
	...Object.fromEntries(["Priority", "Times", "Blacklist", "Whitelist", "Admin", "Schedule"]
		.flatMap(list => ["add", "save", "remove"].map(verb => [`${verb}${list}`, LogType.Access]))),
};

/** Adds it to the website's change log, and to the bot's log channel if there is one. */
export function record({ store, admin, body }: Context, text: string) {
	WebsiteLogUtils.add(store.guild.id, admin.id, LOG_TYPES[body.type] ?? LogType.Settings, text);
	LoggingUtils.log(store, true, `${admin} ${escapeMarkdown(text)} on the website.`).catch(() => null);
}

export function toId(value: unknown) {
	if (typeof value !== "string" || !/^\d{1,18}$/.test(value)) throw new ActionError("That isn't there any more.");
	return BigInt(value);
}

export function toUserId(value: unknown): Snowflake {
	if (typeof value !== "string" || !/^\d{1,20}$/.test(value)) throw new ActionError("I can't find that person.");
	return value;
}

export async function getName(store: Store, userId: Snowflake) {
	return (await store.jsMember(userId))?.displayName ?? "Someone";
}

/** Throws unless the bot can post in the channel. */
export async function getPostableChannel({ guild }: Context, channelId: Snowflake, extra: bigint[] = []) {
	const channel = await guild.channels.fetch(channelId).catch(() => null) as GuildTextBasedChannel;
	const me = await guild.members.fetchMe();
	if (!channel?.permissionsFor(me)?.has([PermissionFlagsBits.ViewChannel, PermissionFlagsBits.SendMessages, ...extra])) {
		throw new ActionError(`I can't post in ${channel ? `#${channel.name}` : "that channel"}. Give the bot View Channel, Send Messages and Embed Links there, then try again.`);
	}
	return channel;
}
