import { ChannelType, type Guild, type GuildBasedChannel } from "discord.js";

import type { DbGuild, DbQueue } from "../db/schema.ts";
import { Color, DisplayUpdateType, MemberDisplayType, PullMessageDisplayType, Scope, TimestampType } from "../types/db.types.ts";
import { DurationUtils } from "../utils/duration.utils.ts";

type Option = [value: string, label: string];

export interface Field {
	key: string;
	type: "number" | "text" | "toggle" | "select" | "duration";
	label: string;
	hint?: string;
	placeholder?: string;
	min?: number;
	max?: number;
	// saved as empty in the database when it's 0
	zeroIsNull?: boolean;
	options?: Option[] | ((guild: Guild) => Option[]);
}

export interface FieldGroup {
	name: string;
	fields: Field[];
}

type Values = Record<string, string | number | boolean>;

const byName = (a: { name: string }, b: { name: string }) => a.name.localeCompare(b.name);

export const roles = (guild: Guild): Option[] => [
	["", "None"],
	// The role with the server's id is @everyone
	...[...guild.roles.cache.values()].filter(role => role.id !== guild.id && !role.managed).sort(byName).map(role => [role.id, role.name] as Option),
];

const channels = (type: ChannelType, none: string, prefix = "") => (guild: Guild): Option[] => [
	["", none],
	...[...guild.channels.cache.values() as IterableIterator<GuildBasedChannel>].filter(channel => channel.type === type).sort(byName)
		.map(channel => [channel.id, prefix + channel.name] as Option),
];

export const textChannels = (none: string) => channels(ChannelType.GuildText, none, "#");

const COLOR_OPTIONS = Object.entries(Color).map(([name, value]) => [value, name.replace(/([a-z])([A-Z])/g, "$1 $2")] as Option);

/** Every setting of `/queues set`, `/waitlist set` and `/waitlist hold-role`. */
export const QUEUE_SETTINGS: FieldGroup[] = [
	{
		name: "General",
		fields: [
			{ key: "name", type: "text", label: "Queue name", max: 100 },
			{ key: "lockToggle", type: "toggle", label: "Lock the queue", hint: "Nobody can join while it's locked" },
			{ key: "size", type: "number", label: "Most people allowed", hint: "0 means no limit", zeroIsNull: true },
			{ key: "requireMessageToJoin", type: "toggle", label: "Ask for a message when joining" },
			{ key: "rejoinGracePeriod", type: "number", label: "Seconds to get their spot back after leaving", hint: "0 turns this off" },
			{ key: "roleInQueueId", type: "select", label: "Role for people in this queue", options: roles },
		],
	},
	{
		name: "Calls and holds",
		fields: [
			{ key: "callTimeoutMinutes", type: "number", label: "Minutes to answer a call", hint: "After this they're removed from the queue", min: 1 },
			{ key: "holdRoleId", type: "select", label: "Role to ping when someone needs a hold", options: roles },
		],
	},
	{
		name: "Activity checks",
		fields: [
			{ key: "readyCheckMinutes", type: "number", label: "Minutes without activity before a check", hint: "0 turns checks off", zeroIsNull: true },
			{ key: "readyCheckAnswerMinutes", type: "number", label: "Minutes to answer a check", min: 1 },
			{ key: "readyCheckAttempts", type: "number", label: "Checks they can miss before being removed", hint: "1 to 10", min: 1, max: 10 },
		],
	},
	{
		name: "Long queue note",
		fields: [
			{ key: "longQueueSize", type: "number", label: "Show when more than this many are waiting", hint: "0 turns this off", zeroIsNull: true },
			{ key: "longQueueWaitMinutes", type: "duration", label: "Show when the longest wait is over", hint: "Leave blank to turn this off", placeholder: "2h 30m" },
			{ key: "longQueueNote", type: "text", label: "Note to show", max: 300 },
		],
	},
	{
		name: "Appearance",
		fields: [
			{ key: "color", type: "select", label: "Color", options: COLOR_OPTIONS },
			{ key: "header", type: "text", label: "Text at the top of the queue", max: 1000 },
			{
				key: "buttonsToggle", type: "select", label: "Buttons to show",
				options: [[Scope.All, "All buttons"], [Scope.NonAdmin, "Member buttons only"], [Scope.Admin, "Admin buttons only"], [Scope.None, "No buttons"]],
			},
			{
				key: "memberDisplayType", type: "select", label: "Show people by",
				options: [[MemberDisplayType.Mention, "Discord tag"], [MemberDisplayType.Username, "Username"], [MemberDisplayType.DisplayName, "Display name"]],
			},
			{
				key: "timestampType", type: "select", label: "Show when they joined",
				options: [[TimestampType.Off, "Off"], [TimestampType.Date, "Date"], [TimestampType.Time, "Time"], [TimestampType.DateAndTime, "Date and time"], [TimestampType.Relative, "How long ago"]],
			},
			{ key: "inlineToggle", type: "toggle", label: "Show people in columns" },
			{ key: "badgeToggle", type: "toggle", label: "Show badges beside the queue name" },
			{ key: "scheduleDisplayToggle", type: "toggle", label: "Show scheduled commands" },
			{
				key: "displayUpdateType", type: "select", label: "When the queue changes",
				options: [
					[DisplayUpdateType.Edit, "Edit the same message"],
					[DisplayUpdateType.LatestMessage, "Edit the latest message"],
					[DisplayUpdateType.Replace, "Delete it and post again"],
					[DisplayUpdateType.New, "Post a new message"],
				],
			},
		],
	},
	{
		name: "Pull",
		fields: [
			{ key: "pullBatchSize", type: "number", label: "People taken per pull", min: 1 },
			{ key: "pullMessage", type: "text", label: "Message to include", max: 1000 },
			{
				key: "pullMessageDisplayType", type: "select", label: "Who sees the pull message",
				options: [[PullMessageDisplayType.Private, "Only the admin"], [PullMessageDisplayType.Public, "The whole channel"], [PullMessageDisplayType.None, "Nobody"]],
			},
			{ key: "dmOnPullToggle", type: "toggle", label: "DM people when they're pulled" },
			{ key: "roleOnPullId", type: "select", label: "Role to give people who are pulled", options: roles },
			{ key: "rejoinCooldownPeriod", type: "number", label: "Seconds before they can join again", hint: "0 turns this off" },
			{ key: "autopullToggle", type: "toggle", label: "Pull people automatically", hint: "Needs a voice channel to move them to" },
		],
	},
	{
		name: "Voice",
		fields: [
			{ key: "voiceOnlyToggle", type: "toggle", label: "Only people in the voice channel can join" },
			{ key: "voiceDestinationChannelId", type: "select", label: "Move pulled people to", options: channels(ChannelType.GuildVoice, "No voice channel") },
		],
	},
];

/** Settings that apply to the whole server. */
export const BOT_SETTINGS: FieldGroup[] = [
	{
		name: "Holds",
		fields: [
			{ key: "maxHolds", type: "number", label: "Holds each person gets", hint: "0 turns holds off" },
			{ key: "holdIntervalMinutes", type: "duration", label: "How long until a used hold comes back", hint: "Up to 30 days", placeholder: "24h" },
			{ key: "holdMinutes", type: "number", label: "Minutes one hold lasts", min: 1 },
		],
	},
	{
		name: "Channels",
		fields: [
			{ key: "readyCheckChannelId", type: "select", label: "Activity checks, if someone blocks DMs", options: textChannels("The queue's own channel") },
			{ key: "logChannelId", type: "select", label: "Bot log", options: textChannels("No log") },
			{ key: "logScope", type: "select", label: "What to log", options: [[Scope.All, "Everything"], [Scope.Admin, "Admin actions only"], [Scope.NonAdmin, "Member actions only"]] },
		],
	},
	{
		name: "Queue times page",
		fields: [
			{ key: "timesRoleId", type: "select", label: "Role that can see it", hint: "The page at /times only shows the busiest times and average waits. Admins can always see it", options: roles },
		],
	},
];

/** Settings for people's absences, which have nothing to do with queues. */
export const AWAY_SETTINGS: FieldGroup[] = [
	{
		name: "Absences",
		fields: [
			{ key: "awayChannelId", type: "select", label: "Channel for the form", hint: "People press a button there to say when they'll be away", options: textChannels("Not posted") },
		],
	},
];

/** The guild's blacklist of players. Only server administrators can change these. */
export const BLACKLIST_SETTINGS: FieldGroup[] = [
	{
		name: "Blacklist",
		fields: [
			{ key: "blacklistRoleId", type: "select", label: "Role that approves reports", hint: "Being a bot admin isn't enough. People with Discord's Administrator permission can always do it", options: roles },
			{ key: "blacklistReviewChannelId", type: "select", label: "Channel where reports are sent", hint: "Use a private one. The role is pinged there", options: textChannels("None, reports are off") },
			{ key: "blacklistFormChannelId", type: "select", label: "Channel for the report button", hint: "Everyone can also use /report", options: textChannels("Not posted") },
			{ key: "blacklistViewRoleId", type: "select", label: "Role that can see the page for members", hint: "It's at /blacklist, and never shows who reported someone", options: roles },
		],
	},
];

const DEFAULTS: Values = { timestampType: TimestampType.Off, logScope: Scope.All };

function getOptions(field: Field, guild: Guild) {
	return typeof field.options === "function" ? field.options(guild) : field.options;
}

/** The fields as the page needs them, with roles and channels filled in. */
export function describeSettings(groups: FieldGroup[], guild: Guild) {
	return groups.map(({ name, fields }) => ({
		name,
		fields: fields.map(field => ({ ...field, options: getOptions(field, guild) })),
	}));
}

export function readSettings(groups: FieldGroup[], row: DbQueue | DbGuild): Values {
	const values: Values = {};
	for (const { key, type } of groups.flatMap(group => group.fields)) {
		const stored = (row as any)[key] ?? DEFAULTS[key];
		values[key] =
			type === "number" ? Number(stored ?? 0) :
				type === "toggle" ? Boolean(stored) :
					type === "duration" ? (stored ? DurationUtils.format(stored) : "") :
						String(stored ?? "");
	}
	return values;
}

export class SettingError extends Error {
	constructor(public group: string, message: string) {
		super(message);
	}
}

/** Checks what was sent and returns only what changed, ready for the database. */
export function parseSettings(groups: FieldGroup[], row: DbQueue | DbGuild, sent: unknown, guild: Guild) {
	const before = readSettings(groups, row);
	const changed: Record<string, any> = {};
	for (const { name, fields } of groups) {
		for (const field of fields) {
			const value = (sent as any)?.[field.key];
			if (value === undefined || value === before[field.key]) continue;
			changed[field.key] = parseField(name, field, value, guild);
		}
	}
	return changed;
}

function parseField(group: string, field: Field, value: unknown, guild: Guild) {
	const { label, type, min = 0, max = 1_000_000 } = field;
	switch (type) {
		case "toggle":
			return value === true;
		case "number": {
			const number = Number(value);
			if (value === "" || !Number.isInteger(number) || number < min || number > max) {
				throw new SettingError(group, `"${label}" needs to be a whole number${field.max ? ` from ${min} to ${max}` : `, ${min} or more`}.`);
			}
			return field.zeroIsNull && !number ? null : BigInt(number);
		}
		case "duration": {
			const minutes = String(value).trim() ? DurationUtils.parse(String(value)) : 0n;
			if (minutes === null) throw new SettingError(group, `"${label}" needs to be a time like 2h 30m, 90m or 3h.`);
			return minutes || null;
		}
		case "select":
			if (!getOptions(field, guild).some(([option]) => option === value)) {
				throw new SettingError(group, `Choose "${label}" again. That option isn't there any more.`);
			}
			return value || null;
		case "text":
			return String(value).trim().substring(0, max) || null;
	}
}
