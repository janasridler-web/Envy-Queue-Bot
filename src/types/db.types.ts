import type { DbGuild } from "../db/schema.ts";

export enum Scope {
	NonAdmin = "non-admin",
	Admin = "admin",
	All = "all",
	None = "none",
}

export enum MissedType {
	Call = "call",
	ReadyCheck = "ready_check",
}

export enum QueueEvent {
	Joined = "joined",
	// how a call ended
	Accepted = "accepted",
	Declined = "declined",
	Missed = "missed",
}

/** What an entry in the website's change log is about. */
export enum LogType {
	Calls = "calls",
	People = "people",
	Access = "access",
	Settings = "settings",
	// people the bot removed for not answering
	Missed = "missed",
	Blacklist = "blacklist",
}

export enum ReportStatus {
	Waiting = "waiting",
	Approved = "approved",
	Declined = "declined",
}

/** Why a player is on the blacklist. The names are in GuildBlacklistUtils.CATEGORIES. */
export enum BlacklistCategory {
	KillStealer = "kser",
	Scammer = "scammer",
	Toxic = "toxic",
	ChannelTakeover = "takeover",
	DeathThreats = "death-threats",
	SoldSpot = "sold-spot",
	QueueSkipping = "queue-skipping",
	Macro = "macro",
	HuntedGuildies = "hunted-guildies",
}

/** Of someone who applied to join the server. Rejected ones aren't kept. These are Discord's own names. */
export enum ApplicationStatus {
	Submitted = "SUBMITTED",
	Approved = "APPROVED",
}

export enum AccountStatus {
	// has the same name, and nobody has checked yet
	Possible = "possible",
	Same = "same",
	Different = "different",
}

export enum AwayActivity {
	Limited = "limited",
	Unavailable = "unavailable",
}

export enum ScheduleCommand {
	Clear = "clear",
	Pull = "pull",
	Show = "show",
	Shuffle = "shuffle",
	Lock = "lock",
	Unlock = "unlock",
	PrioritizeAdd = "prioritize_add",
	PrioritizeRemove = "prioritize_remove",
}

export enum Color {
	Raspberry = "#d2075c",
	DarkRed = "#810d05",
	Red = "#FF0000",
	DarkOrange = "#f57a02",
	Orange = "#FFA500",
	Gold = "#ffc400",
	Yellow = "#FFFF00",
	Lime = "#2fff00",
	Green = "#07b200",
	DarkGreen = "#018101",
	Teal = "#06a185",
	Aqua = "#06e2ea",
	SkyBlue = "#42aaec",
	Blue = "#0022ff",
	DarkBlue = "#1405d2",
	Indigo = "#4c1fd5",
	DarkPurple = "#520cb2",
	Purple = "#7003c9",
	Pink = "#e65af6",
	White = "#FFFFFF",
	LightGrey = "#bdbdbd",
	DarkGrey = "#262626",
	Black = "#000000",
	Random = "Random",
}

export enum MemberDisplayType {
	Mention = "mention",
	Username = "username",
	DisplayName = "display_name",
}

export enum DisplayUpdateType {
	Edit = "edit",
	Replace = "replace",
	New = "new",
	LatestMessage = "latest_message",
}

export enum TimestampType {
	Off = "off",
	Date = "date",
	Time = "time",
	DateAndTime = "date and time",
	Relative = "relative",
}

export enum MemberRemovalReason {
	Left = "left",
	Kicked = "kicked",
	Pulled = "pulled",
	NotFound = "not found",
}

export enum PullMessageDisplayType {
	None = "none",
	Private = "private",
	Public = "public",
}

export type GuildStat = keyof Omit<DbGuild, "guildId" | "joinTime" | "lastUpdateTime" | "logChannelId" | "logScope" | "holdMinutes" | "maxHolds" | "holdIntervalMinutes" | "readyCheckChannelId" | "awayChannelId" | "awayMessageId">;