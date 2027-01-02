import type { ColorResolvable, Snowflake } from "discord.js";
import { index, integer, sqliteTable, text, unique } from "drizzle-orm/sqlite-core";
import { get } from "lodash-es";

import {
	AccountStatus,
	ApplicationStatus,
	AwayActivity,
	BlacklistCategory,
	Color,
	DisplayUpdateType,
	LogType,
	MemberDisplayType,
	MemberRemovalReason,
	MissedType,
	PullMessageDisplayType,
	QueueEvent,
	ReportStatus,
	ScheduleCommand,
	Scope,
	TimestampType,
} from "../types/db.types.ts";

export const GUILD_TABLE = sqliteTable("guild", ({
	guildId: text("guild_id").$type<Snowflake>().primaryKey(),

	logChannelId: text("log_channel_id").$type<Snowflake>(),
	logScope: text("log_scope").$type<Scope>(),

	joinTime: integer("joinTime").$type<bigint>().notNull().$defaultFn(() => BigInt(Date.now())),
	lastUpdateTime: integer("last_updated_time").$type<bigint>().notNull().$defaultFn(() => BigInt(Date.now())),
	messagesReceived: integer("messages_received").$type<bigint>().notNull().default(0n),
	commandsReceived: integer("commands_received").$type<bigint>().notNull().default(0n),
	buttonsReceived: integer("buttons_received").$type<bigint>().notNull().default(0n),
	queuesAdded: integer("queues_added").$type<bigint>().notNull().default(0n),
	voicesAdded: integer("voices_added").$type<bigint>().notNull().default(0n),
	displaysAdded: integer("displays_added").$type<bigint>().notNull().default(0n),
	membersAdded: integer("members_added").$type<bigint>().notNull().default(0n),
	schedulesAdded: integer("schedules_added").$type<bigint>().notNull().default(0n),
	whitelistedAdded: integer("whitelisted_added").$type<bigint>().notNull().default(0n),
	blacklistedAdded: integer("blacklisted_added").$type<bigint>().notNull().default(0n),
	prioritizedAdded: integer("prioritized_added").$type<bigint>().notNull().default(0n),
	adminsAdded: integer("admins_added").$type<bigint>().notNull().default(0n),
	archivedMembersAdded: integer("archived_members_added").$type<bigint>().notNull().default(0n),

	// "I am holding" and "I need hold". 0 holds turns both off.
	holdMinutes: integer("hold_minutes").$type<bigint>().notNull().default(30n),
	maxHolds: integer("holds_per_day").$type<bigint>().notNull().default(0n), // per person per interval
	holdIntervalMinutes: integer("hold_interval_minutes").$type<bigint>().notNull().default(1440n),

	// Where ready checks go if someone blocks DMs. null = the queue's own channel.
	readyCheckChannelId: text("ready_check_channel_id").$type<Snowflake>(),

	// The message with the time away form's button
	awayChannelId: text("away_channel_id").$type<Snowflake>(),
	timesRoleId: text("times_role_id").$type<Snowflake>(), // can see the queue times page on the website
	awayMessageId: text("away_message_id").$type<Snowflake>(),

	// The guild blacklist. Nobody can report players until there's a role and a channel for reviewing them.
	blacklistRoleId: text("blacklist_role_id").$type<Snowflake>(),
	blacklistReviewChannelId: text("blacklist_review_channel_id").$type<Snowflake>(),
	blacklistFormChannelId: text("blacklist_form_channel_id").$type<Snowflake>(),
	blacklistFormMessageId: text("blacklist_form_message_id").$type<Snowflake>(),
	blacklistViewRoleId: text("blacklist_view_role_id").$type<Snowflake>(), // can see the blacklist page for members on the website

	// Reading names in the game from applications to join the server
	applicationsToggle: integer("applications_toggle", { mode: "boolean" }).notNull().default(false),
	applicationQuestions: text("application_questions", { mode: "json" }).$type<string[]>().notNull().default([]),
}));

export type NewGuild = typeof GUILD_TABLE.$inferInsert;
export type DbGuild = typeof GUILD_TABLE.$inferSelect;


export const QUEUE_TABLE = sqliteTable("queue", ({
	id: integer("id").$type<bigint>().primaryKey({ autoIncrement: true }),

	name: text("name").notNull(),
	guildId: text("guild_id").$type<Snowflake>().notNull().references(() => GUILD_TABLE.guildId, { onDelete: "cascade" }),

	// configurable queue properties
	autopullToggle: integer("autopull_toggle", { mode: "boolean" }).notNull().default(false),
	badgeToggle: integer("badge_toggle", { mode: "boolean" }).notNull().default(true),
	color: text("color").$type<ColorResolvable>().notNull().default(get(Color, process.env.DEFAULT_COLOR) as ColorResolvable),
	displayUpdateType: text("display_update_type").$type<DisplayUpdateType>().notNull().default(DisplayUpdateType.Edit),
	dmOnPullToggle: integer("dm_on_pull_toggle", { mode: "boolean" }).notNull().default(true),
	buttonsToggle: text("buttons_toggles").$type<Scope>().notNull().default(Scope.All),
	header: text("header"),
	inlineToggle: integer("inline_toggle", { mode: "boolean" }).notNull().default(false),
	lockToggle: integer("lock_toggle", { mode: "boolean" }).notNull().default(false),
	memberDisplayType: text("member_display_type").$type<MemberDisplayType>().notNull().default(MemberDisplayType.Mention),
	pullBatchSize: integer("pull_batch_size").$type<bigint>().notNull().default(1n),
	pullMessage: text("pull_message"),
	pullMessageDisplayType: text("pull_message_display_type").$type<PullMessageDisplayType>().notNull().default(PullMessageDisplayType.Private),
	rejoinCooldownPeriod: integer("rejoin_cooldown_period").$type<bigint>().notNull().default(0n),
	rejoinGracePeriod: integer("rejoin_grace_period").$type<bigint>().notNull().default(0n),
	requireMessageToJoin: integer("require_message_to_join", { mode: "boolean" }).default(false),
	roleInQueueId: text("role_in_queue_id").$type<Snowflake>(),
	roleOnPullId: text("role_on_pull_id").$type<Snowflake>(),
	scheduleDisplayToggle: integer("schedule_display_toggle", { mode: "boolean" }).notNull().default(true),
	size: integer("size").$type<bigint>(),
	timestampType: text("time_display_type").$type<TimestampType>().default(TimestampType.Off),
	voiceDestinationChannelId: text("voice_destination_channel_id").$type<Snowflake>(),
	voiceOnlyToggle: integer("voice_only_toggle", { mode: "boolean" }).notNull().default(false),

	// configured with /waitlist
	callTimeoutMinutes: integer("call_timeout_minutes").$type<bigint>().notNull().default(5n),
	readyCheckMinutes: integer("ready_check_minutes").$type<bigint>(), // null = no ready checks
	readyCheckAnswerMinutes: integer("ready_check_answer_minutes").$type<bigint>().notNull().default(10n),
	readyCheckAttempts: integer("ready_check_attempts").$type<bigint>().notNull().default(1n), // unanswered checks before removal
	longQueueSize: integer("long_queue_size").$type<bigint>(),
	longQueueWaitMinutes: integer("long_queue_wait_minutes").$type<bigint>(),
	longQueueNote: text("long_queue_note"),

	// Pinged when someone presses "I need hold". null = nobody.
	holdRoleId: text("hold_role_id").$type<Snowflake>(),
}),
(table) => ({
	unq: unique().on(table.name, table.guildId),
	guildIdIndex: index("queue_guild_id_index").on(table.guildId),
}));

export type NewQueue = typeof QUEUE_TABLE.$inferInsert;
export type DbQueue = typeof QUEUE_TABLE.$inferSelect;


export const VOICE_TABLE = sqliteTable("voice", ({
	id: integer("id").$type<bigint>().primaryKey({ autoIncrement: true }),

	guildId: text("guild_id").$type<Snowflake>().notNull().references(() => GUILD_TABLE.guildId, { onDelete: "cascade" }),
	queueId: integer("queue_id").$type<bigint>().notNull().references(() => QUEUE_TABLE.id, { onDelete: "cascade" }),
	sourceChannelId: text("source_channel_id").$type<Snowflake>().notNull(),
	joinSyncToggle: integer("join_sync_toggle", { mode: "boolean" }).notNull().default(true),
	leaveSyncToggle: integer("leave_sync_toggle", { mode: "boolean" }).notNull().default(true),
}),
(table) => ({
	unq: unique().on(table.queueId, table.sourceChannelId),
	guildIdIndex: index("voice_guild_id_index").on(table.guildId),
}));

export type NewVoice = typeof VOICE_TABLE.$inferInsert;
export type DbVoice = typeof VOICE_TABLE.$inferSelect;


export const DISPLAY_TABLE = sqliteTable("display", ({
	id: integer("id").$type<bigint>().primaryKey({ autoIncrement: true }),

	guildId: text("guild_id").notNull().references(() => GUILD_TABLE.guildId, { onDelete: "cascade" }),
	queueId: integer("queue_id").$type<bigint>().notNull().references(() => QUEUE_TABLE.id, { onDelete: "cascade" }),
	displayChannelId: text("display_channel_id").notNull(),
	lastMessageId: text("last_message_id").$type<Snowflake>(),
}),
(table) => ({
	unq: unique().on(table.queueId, table.displayChannelId),
	guildIdIndex: index("display_guild_id_index").on(table.guildId),
}));

export type NewDisplay = typeof DISPLAY_TABLE.$inferInsert;
export type DbDisplay = typeof DISPLAY_TABLE.$inferSelect;


export const MEMBER_TABLE = sqliteTable("member", ({
	id: integer("id").$type<bigint>().primaryKey({ autoIncrement: true }),

	guildId: text("guild_id").notNull().references(() => GUILD_TABLE.guildId, { onDelete: "cascade" }),
	queueId: integer("queue_id").$type<bigint>().notNull().references(() => QUEUE_TABLE.id, { onDelete: "cascade" }),
	userId: text("user_id").$type<Snowflake>().notNull(),
	message: text("message"),
	positionTime: integer("position_time").$type<bigint>().notNull().$defaultFn(() => BigInt(Date.now())),
	joinTime: integer("join_time").$type<bigint>().notNull().$defaultFn(() => BigInt(Date.now())),
	priorityOrder: integer("priority_order").$type<bigint>(),
	// last time they used the bot; null means they haven't since joining
	confirmedTime: integer("confirmed_time").$type<bigint>(),
}),
(table) => ({
	unq: unique().on(table.queueId, table.userId),
	guildIdIndex: index("member_guild_id_index").on(table.guildId),
	priorityOrderIndex: index("member_priority_order_index").on(table.priorityOrder),
	positionTimeIndex: index("member_position_time_index").on(table.positionTime),
}));

export type NewMember = typeof MEMBER_TABLE.$inferInsert;
export type DbMember = typeof MEMBER_TABLE.$inferSelect;


export const SCHEDULE_TABLE = sqliteTable("schedule", ({
	id: integer("id").$type<bigint>().primaryKey({ autoIncrement: true }),

	guildId: text("guild_id").notNull().references(() => GUILD_TABLE.guildId, { onDelete: "cascade" }),
	queueId: integer("queue_id").$type<bigint>().notNull().references(() => QUEUE_TABLE.id, { onDelete: "cascade" }),
	command: text("command").notNull().$type<ScheduleCommand>(),
	cron: text("cron").notNull(),
	// Empty subject identifies schedules that do not target a user or role.
	subjectId: text("subject_id").$type<Snowflake>().notNull().default(""),
	isRole: integer("is_role", { mode: "boolean" }).notNull().default(false),
	priorityOrder: integer("priority_order").$type<bigint>(),
	timezone: text("timezone").default(process.env.DEFAULT_SCHEDULE_TIMEZONE),
	messageChannelId: text("message_channel_id").$type<Snowflake>(),
	reason: text("reason"),
	// when it last ran, was created or was edited; used to catch up on priority changes missed while offline
	lastRunAt: integer("last_run_at").$type<bigint>().$defaultFn(() => BigInt(Date.now())),
}),
(table) => ({
	unq: unique().on(table.queueId, table.command, table.cron, table.timezone, table.subjectId),
	guildIdIndex: index("schedule_guild_id_index").on(table.guildId),
}));

export type NewSchedule = typeof SCHEDULE_TABLE.$inferInsert;
export type DbSchedule = typeof SCHEDULE_TABLE.$inferSelect;


export const BLACKLISTED_TABLE = sqliteTable("blacklisted", ({
	id: integer("id").$type<bigint>().primaryKey({ autoIncrement: true }),

	guildId: text("guild_id").notNull().references(() => GUILD_TABLE.guildId, { onDelete: "cascade" }),
	queueId: integer("queue_id").$type<bigint>().notNull().references(() => QUEUE_TABLE.id, { onDelete: "cascade" }),
	subjectId: text("subject_id").$type<Snowflake>().notNull(),
	isRole: integer("is_role", { mode: "boolean" }).notNull(),
	reason: text("reason"),
}),
(table) => ({
	unq: unique().on(table.queueId, table.subjectId),
	guildIdIndex: index("blacklisted_guild_id_index").on(table.guildId),
}));

export type NewBlacklisted = typeof BLACKLISTED_TABLE.$inferInsert;
export type DbBlacklisted = typeof BLACKLISTED_TABLE.$inferSelect;


export const WHITELISTED_TABLE = sqliteTable("whitelisted", ({
	id: integer("id").$type<bigint>().primaryKey({ autoIncrement: true }),

	guildId: text("guild_id").notNull().references(() => GUILD_TABLE.guildId, { onDelete: "cascade" }),
	queueId: integer("queue_id").$type<bigint>().notNull().references(() => QUEUE_TABLE.id, { onDelete: "cascade" }),
	subjectId: text("subject_id").$type<Snowflake>().notNull(),
	isRole: integer("is_role", { mode: "boolean" }).notNull(),
	reason: text("reason"),
}),
(table) => ({
	unq: unique().on(table.queueId, table.subjectId),
	guildIdIndex: index("whitelisted_guild_id_index").on(table.guildId),
}));

export type NewWhitelisted = typeof WHITELISTED_TABLE.$inferInsert;
export type DbWhitelisted = typeof WHITELISTED_TABLE.$inferSelect;


export const PRIORITIZED_TABLE = sqliteTable("prioritized", ({
	id: integer("id").$type<bigint>().primaryKey({ autoIncrement: true }),

	guildId: text("guild_id").notNull().references(() => GUILD_TABLE.guildId, { onDelete: "cascade" }),
	queueId: integer("queue_id").$type<bigint>().notNull().references(() => QUEUE_TABLE.id, { onDelete: "cascade" }),
	subjectId: text("subject_id").$type<Snowflake>().notNull(),
	isRole: integer("is_role", { mode: "boolean" }).notNull(),
	priorityOrder: integer("priority_order").$type<bigint>().notNull().default(5n),
	// added by a schedule, so a schedule may remove it again
	isScheduled: integer("is_scheduled", { mode: "boolean" }).notNull().default(false),
	reason: text("reason"),
}),
(table) => ({
	unq: unique().on(table.queueId, table.subjectId),
	guildIdIndex: index("prioritized_guild_id_index").on(table.guildId),
}));

export type NewPrioritized = typeof PRIORITIZED_TABLE.$inferInsert;
export type DbPrioritized = typeof PRIORITIZED_TABLE.$inferSelect;


export const ADMIN_TABLE = sqliteTable("admin", ({
	id: integer("id").$type<bigint>().primaryKey({ autoIncrement: true }),

	guildId: text("guild_id").notNull().references(() => GUILD_TABLE.guildId, { onDelete: "cascade" }),
	subjectId: text("subject_id").$type<Snowflake>().notNull(),
	isRole: integer("is_role", { mode: "boolean" }).notNull(),
}),
(table) => ({
	unq: unique().on(table.guildId, table.subjectId),
	guildIdIndex: index("admin_guild_id_index").on(table.guildId),
}));

export type NewAdmin = typeof ADMIN_TABLE.$inferInsert;
export type DbAdmin = typeof ADMIN_TABLE.$inferSelect;


export const ARCHIVED_MEMBER_TABLE = sqliteTable("archived_member", ({
	id: integer("id").$type<bigint>().primaryKey({ autoIncrement: true }),

	guildId: text("guild_id").notNull(),
	queueId: integer("queue_id").$type<bigint>().notNull(),
	userId: text("user_id").$type<Snowflake>().notNull(),
	message: text("message"),
	positionTime: integer("position_time").$type<bigint>().notNull().$defaultFn(() => BigInt(Date.now())),
	joinTime: integer("join_time").$type<bigint>().notNull().$defaultFn(() => BigInt(Date.now())),
	archivedTime: integer("archived_time").$type<bigint>().notNull().$defaultFn(() => BigInt(Date.now())),
	reason: text("reason").$type<MemberRemovalReason>().notNull(),
	// Set if the bot removed them for not answering, so an admin can put them back
	missed: text("missed").$type<MissedType>(),
}),
(table) => ({
	unq: unique().on(table.queueId, table.userId),
}));

export type NewArchivedMember = typeof ARCHIVED_MEMBER_TABLE.$inferInsert;
export type DbArchivedMember = typeof ARCHIVED_MEMBER_TABLE.$inferSelect;


// A player who has been called and hasn't answered yet. One per queue.
export const ACTIVE_CALL_TABLE = sqliteTable("active_call", ({
	id: integer("id").$type<bigint>().primaryKey({ autoIncrement: true }),

	guildId: text("guild_id").$type<Snowflake>().notNull().references(() => GUILD_TABLE.guildId, { onDelete: "cascade" }),
	// No foreign keys here: the call is ended in code so that its message is cleaned up too
	queueId: integer("queue_id").$type<bigint>().notNull(),
	memberId: integer("member_id").$type<bigint>().notNull(),
	userId: text("user_id").$type<Snowflake>().notNull(),
	queueName: text("queue_name").notNull(),
	calledBy: text("called_by").$type<Snowflake>().notNull(),
	gameChannel: text("game_channel").notNull(),
	messageChannelId: text("message_channel_id").$type<Snowflake>().notNull(),
	messageId: text("message_id").$type<Snowflake>(),
	dmMessageId: text("dm_message_id").$type<Snowflake>(),
	// The answer is then shown on the website instead of in Discord
	fromWebsite: integer("from_website", { mode: "boolean" }).notNull().default(false),
	expiresAt: integer("expires_at").$type<bigint>().notNull(),
}),
(table) => ({
	unq: unique().on(table.queueId),
}));

export type DbActiveCall = typeof ACTIVE_CALL_TABLE.$inferSelect;


// People who only want to be called in the channel, not by DM
export const CALL_DM_OFF_TABLE = sqliteTable("call_dm_off", ({
	id: integer("id").$type<bigint>().primaryKey({ autoIncrement: true }),

	guildId: text("guild_id").$type<Snowflake>().notNull().references(() => GUILD_TABLE.guildId, { onDelete: "cascade" }),
	userId: text("user_id").$type<Snowflake>().notNull(),
}),
(table) => ({
	unq: unique().on(table.guildId, table.userId),
}));


// A player who said they're on the way. Kept for a while for "Put back" and /positions.
export const ACCEPTED_CALL_TABLE = sqliteTable("accepted_call", ({
	id: integer("id").$type<bigint>().primaryKey({ autoIncrement: true }),

	guildId: text("guild_id").$type<Snowflake>().notNull().references(() => GUILD_TABLE.guildId, { onDelete: "cascade" }),
	queueId: integer("queue_id").$type<bigint>().notNull().references(() => QUEUE_TABLE.id, { onDelete: "cascade" }),
	userId: text("user_id").$type<Snowflake>().notNull(),
	calledBy: text("called_by").$type<Snowflake>().notNull(),
	gameChannel: text("game_channel").notNull(),
	// their old spot
	message: text("message"),
	positionTime: integer("position_time").$type<bigint>().notNull(),
	joinTime: integer("join_time").$type<bigint>().notNull(),
	priorityOrder: integer("priority_order").$type<bigint>(),
	expiresAt: integer("expires_at").$type<bigint>().notNull(),
}));

export type DbAcceptedCall = typeof ACCEPTED_CALL_TABLE.$inferSelect;


// A ready check waiting for an answer. One per person, covering all of their queues.
export const READY_CHECK_TABLE = sqliteTable("ready_check", ({
	id: integer("id").$type<bigint>().primaryKey({ autoIncrement: true }),

	guildId: text("guild_id").$type<Snowflake>().notNull().references(() => GUILD_TABLE.guildId, { onDelete: "cascade" }),
	userId: text("user_id").$type<Snowflake>().notNull(),
	// only set when the check had to go in a server channel instead of a DM
	messageChannelId: text("message_channel_id").$type<Snowflake>(),
	messageId: text("message_id").$type<Snowflake>(),
	attempt: integer("attempt").$type<bigint>().notNull().default(1n),
	expiresAt: integer("expires_at").$type<bigint>().notNull(),
}),
(table) => ({
	unq: unique().on(table.guildId, table.userId),
}));

export type DbReadyCheck = typeof READY_CHECK_TABLE.$inferSelect;


// Someone covering for another player. Old rows are kept for 30 days so admins can spot abuse.
export const HOLD_TABLE = sqliteTable("hold", ({
	id: integer("id").$type<bigint>().primaryKey({ autoIncrement: true }),

	guildId: text("guild_id").$type<Snowflake>().notNull().references(() => GUILD_TABLE.guildId, { onDelete: "cascade" }),
	userId: text("user_id").$type<Snowflake>().notNull(),
	coveredUserId: text("covered_user_id").$type<Snowflake>().notNull(),
	startedAt: integer("started_at").$type<bigint>().notNull(),
	endsAt: integer("ends_at").$type<bigint>().notNull(),
	gameChannel: text("game_channel"), // where to go, if they answered a request
	active: integer("active", { mode: "boolean" }).notNull().default(true),
}),
(table) => ({
	guildIdIndex: index("hold_guild_id_index").on(table.guildId),
}));

export type DbHold = typeof HOLD_TABLE.$inferSelect;


// Someone asking for a person to hold their spot, until it's answered or runs out
export const HOLD_REQUEST_TABLE = sqliteTable("hold_request", ({
	id: integer("id").$type<bigint>().primaryKey({ autoIncrement: true }),

	guildId: text("guild_id").$type<Snowflake>().notNull().references(() => GUILD_TABLE.guildId, { onDelete: "cascade" }),
	userId: text("user_id").$type<Snowflake>().notNull(),
	queueName: text("queue_name").notNull(),
	gameChannel: text("game_channel").notNull().default(""),
	messageChannelId: text("message_channel_id").$type<Snowflake>().notNull(),
	messageId: text("message_id").$type<Snowflake>(),
	expiresAt: integer("expires_at").$type<bigint>().notNull(),
}),
(table) => ({
	unq: unique().on(table.guildId, table.userId),
}));

export type DbHoldRequest = typeof HOLD_REQUEST_TABLE.$inferSelect;


// Every call and ready check someone didn't answer, for /afk statistics
export const MISSED_TABLE = sqliteTable("missed", ({
	id: integer("id").$type<bigint>().primaryKey({ autoIncrement: true }),

	guildId: text("guild_id").$type<Snowflake>().notNull().references(() => GUILD_TABLE.guildId, { onDelete: "cascade" }),
	userId: text("user_id").$type<Snowflake>().notNull(),
	type: text("type").$type<MissedType>().notNull(),
	// names, so the record still makes sense after a queue is deleted
	queueNames: text("queue_names").notNull(),
	calledBy: text("called_by").$type<Snowflake>(),
	time: integer("time").$type<bigint>().notNull(),
}),
(table) => ({
	guildTypeTimeIndex: index("missed_guild_id_type_time_index").on(table.guildId, table.type, table.time),
}));

export type DbMissed = typeof MISSED_TABLE.$inferSelect;


// What happened in each queue, for the statistics on the website. Doesn't say who it was. Kept for 90 days.
export const QUEUE_EVENT_TABLE = sqliteTable("queue_event", ({
	id: integer("id").$type<bigint>().primaryKey({ autoIncrement: true }),

	guildId: text("guild_id").$type<Snowflake>().notNull().references(() => GUILD_TABLE.guildId, { onDelete: "cascade" }),
	queueId: integer("queue_id").$type<bigint>().notNull().references(() => QUEUE_TABLE.id, { onDelete: "cascade" }),
	type: text("type").$type<QueueEvent>().notNull(),
	waitMinutes: integer("wait_minutes").$type<bigint>(), // only for accepted calls
	time: integer("time").$type<bigint>().notNull(),
}),
(table) => ({
	guildTimeIndex: index("queue_event_guild_id_time_index").on(table.guildId, table.time),
}));


// When people are away for a while. Not related to queues.
export const AWAY_TABLE = sqliteTable("away", ({
	id: integer("id").$type<bigint>().primaryKey({ autoIncrement: true }),

	guildId: text("guild_id").$type<Snowflake>().notNull().references(() => GUILD_TABLE.guildId, { onDelete: "cascade" }),
	userId: text("user_id").$type<Snowflake>().notNull(),
	username: text("username").notNull(),
	// YYYY-MM-DD
	startDate: text("start_date").notNull(), // first day away
	backDate: text("back_date").notNull(), // first day back
	activity: text("activity").$type<AwayActivity>().notNull(),
}),
(table) => ({
	guildBackIndex: index("away_guild_id_back_date_index").on(table.guildId, table.backDate),
}));

export type DbAway = typeof AWAY_TABLE.$inferSelect;


// Players who can't use any queue, by their name in the game. Has nothing to do with BLACKLISTED_TABLE, which is for Discord accounts in one queue.
export const BLACKLIST_ENTRY_TABLE = sqliteTable("blacklist_entry", ({
	id: integer("id").$type<bigint>().primaryKey({ autoIncrement: true }),

	guildId: text("guild_id").$type<Snowflake>().notNull().references(() => GUILD_TABLE.guildId, { onDelete: "cascade" }),
	ign: text("ign").notNull(),
	ignKey: text("ign_key").notNull(), // for comparing
	reason: text("reason").notNull(),
	guildName: text("guild_name"), // the player's guild in the game
	categories: text("categories", { mode: "json" }).$type<BlacklistCategory[]>().notNull().default([]),
	reporterName: text("reporter_name"), // null if it was added without a report
	addedBy: text("added_by").$type<Snowflake>().notNull(), // or who approved the report
	time: integer("time").$type<bigint>().notNull(),
	// The report's message, which has the screenshots
	channelId: text("channel_id").$type<Snowflake>(),
	messageId: text("message_id").$type<Snowflake>(),
	reportId: integer("report_id").$type<bigint>(), // the report it was made from
}),
(table) => ({
	unq: unique().on(table.guildId, table.ignKey),
}));

export type DbBlacklistEntry = typeof BLACKLIST_ENTRY_TABLE.$inferSelect;


export const BLACKLIST_REPORT_TABLE = sqliteTable("blacklist_report", ({
	id: integer("id").$type<bigint>().primaryKey({ autoIncrement: true }),

	guildId: text("guild_id").$type<Snowflake>().notNull().references(() => GUILD_TABLE.guildId, { onDelete: "cascade" }),
	ign: text("ign").notNull(),
	ignKey: text("ign_key").notNull(),
	userId: text("user_id").$type<Snowflake>(), // their Discord account, if it's known
	reason: text("reason").notNull(),
	guildName: text("guild_name"),
	reporterId: text("reporter_id").$type<Snowflake>(),
	reporterName: text("reporter_name").notNull(),
	time: integer("time").$type<bigint>().notNull(),
	channelId: text("channel_id").$type<Snowflake>(),
	messageId: text("message_id").$type<Snowflake>(),

	status: text("status").$type<ReportStatus>().notNull().default(ReportStatus.Waiting),
	decidedBy: text("decided_by").$type<Snowflake>(),
	decidedTime: integer("decided_time").$type<bigint>(),
	note: text("note"), // why it was declined
	witnesses: text("witnesses", { mode: "json" }).$type<Snowflake[]>().notNull().default([]),
	// Once it's approved. These are kept as long as the player is on the blacklist.
	entryId: integer("entry_id").$type<bigint>().references(() => BLACKLIST_ENTRY_TABLE.id, { onDelete: "set null" }),
	categories: text("categories", { mode: "json" }).$type<BlacklistCategory[]>().notNull().default([]),
}),
(table) => ({
	guildStatusIndex: index("blacklist_report_guild_id_status_index").on(table.guildId, table.status),
}));

export type DbBlacklistReport = typeof BLACKLIST_REPORT_TABLE.$inferSelect;


// Discord accounts that belong, might belong, or don't belong to a player on the blacklist
export const BLACKLIST_ACCOUNT_TABLE = sqliteTable("blacklist_account", ({
	id: integer("id").$type<bigint>().primaryKey({ autoIncrement: true }),

	guildId: text("guild_id").$type<Snowflake>().notNull().references(() => GUILD_TABLE.guildId, { onDelete: "cascade" }),
	entryId: integer("entry_id").$type<bigint>().notNull().references(() => BLACKLIST_ENTRY_TABLE.id, { onDelete: "cascade" }),
	userId: text("user_id").$type<Snowflake>().notNull(),
	status: text("status").$type<AccountStatus>().notNull(),
	time: integer("time").$type<bigint>().notNull(),
	channelId: text("channel_id").$type<Snowflake>(),
	messageId: text("message_id").$type<Snowflake>(),
}),
(table) => ({
	unq: unique().on(table.entryId, table.userId),
	guildUserIndex: index("blacklist_account_guild_id_user_id_index").on(table.guildId, table.userId),
}));

export type DbBlacklistAccount = typeof BLACKLIST_ACCOUNT_TABLE.$inferSelect;


// Which name in the game people gave when they applied to join the server. The other answers aren't saved.
/** Players who were taken off the blacklist. They can use the queues, but the reviewers hear about it if they apply to join again. */
export const BLACKLIST_REMOVED_TABLE = sqliteTable("blacklist_removed", ({
	id: integer("id").$type<bigint>().primaryKey({ autoIncrement: true }),

	guildId: text("guild_id").$type<Snowflake>().notNull().references(() => GUILD_TABLE.guildId, { onDelete: "cascade" }),
	ign: text("ign").notNull(),
	ignKey: text("ign_key").notNull(),
	reason: text("reason").notNull(),
	categories: text("categories", { mode: "json" }).$type<BlacklistCategory[]>().notNull().default([]),
	userIds: text("user_ids", { mode: "json" }).$type<Snowflake[]>().notNull().default([]), // their Discord accounts
	removedBy: text("removed_by").$type<Snowflake>().notNull(),
	time: integer("time").$type<bigint>().notNull(),
}),
(table) => ({
	unq: unique().on(table.guildId, table.ignKey),
}));

export type DbBlacklistRemoved = typeof BLACKLIST_REMOVED_TABLE.$inferSelect;


export const APPLICATION_TABLE = sqliteTable("application", ({
	id: integer("id").$type<bigint>().primaryKey({ autoIncrement: true }),

	guildId: text("guild_id").$type<Snowflake>().notNull().references(() => GUILD_TABLE.guildId, { onDelete: "cascade" }),
	requestId: text("request_id").$type<Snowflake>().notNull(),
	userId: text("user_id").$type<Snowflake>().notNull(),
	username: text("username"),
	answer: text("answer"),
	status: text("status").$type<ApplicationStatus>().notNull(),
	time: integer("time").$type<bigint>().notNull(),
}),
(table) => ({
	unq: unique().on(table.guildId, table.requestId),
	guildUserIndex: index("application_guild_id_user_id_index").on(table.guildId, table.userId),
}));

export type DbApplication = typeof APPLICATION_TABLE.$inferSelect;


export const PATCH_NOTE_TABLE = sqliteTable("patch_note", ({
	id: integer("id").$type<bigint>().primaryKey({ autoIncrement: true }),

	fileName: text("file_name").notNull(),
}));

export type NewPatchNote = typeof PATCH_NOTE_TABLE.$inferInsert;
export type DbPatchNote = typeof PATCH_NOTE_TABLE.$inferSelect;


// What admins did on the website, and how calls made there ended. Kept for 90 days.
export const WEBSITE_LOG_TABLE = sqliteTable("website_log", ({
	id: integer("id").$type<bigint>().primaryKey({ autoIncrement: true }),

	guildId: text("guild_id").$type<Snowflake>().notNull().references(() => GUILD_TABLE.guildId, { onDelete: "cascade" }),
	userId: text("user_id").$type<Snowflake>(), // null = the bot
	type: text("type").$type<LogType>().notNull().default(LogType.Settings),
	text: text("text").notNull(),
	time: integer("time").$type<bigint>().notNull(),
}),
(table) => ({
	guildTimeIndex: index("website_log_guild_id_time_index").on(table.guildId, table.time),
}));

// What each person did with the bot, and what happened to them. Only kept for 24 hours.
export const PERSON_LOG_TABLE = sqliteTable("person_log", ({
	id: integer("id").$type<bigint>().primaryKey({ autoIncrement: true }),

	guildId: text("guild_id").$type<Snowflake>().notNull().references(() => GUILD_TABLE.guildId, { onDelete: "cascade" }),
	userId: text("user_id").$type<Snowflake>().notNull(),
	text: text("text").notNull(),
	otherId: text("other_id").$type<Snowflake>(), // someone else who was involved
	time: integer("time").$type<bigint>().notNull(),
}),
(table) => ({
	guildUserIndex: index("person_log_guild_id_user_id_index").on(table.guildId, table.userId),
	timeIndex: index("person_log_time_index").on(table.time),
}));
