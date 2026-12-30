import {
	bold,
	channelMention,
	type GuildTextBasedChannel,
	type InteractionReplyOptions,
	PermissionFlagsBits,
	roleMention,
	SlashCommandBuilder,
	userMention,
} from "discord.js";
import { eq } from "drizzle-orm";
import { compact, groupBy, isNil, omitBy, sortBy, uniq } from "lodash-es";

import { db } from "../../db/db.ts";
import { type DbQueue, GUILD_TABLE } from "../../db/schema.ts";
import { UserOption } from "../../options/base-option.ts";
import { QueuesOption } from "../../options/options/queues.option.ts";
import { WaitlistChannelOption, WaitlistNumberOption, WaitlistRoleOption, WaitlistTextOption } from "../../options/options/waitlist.options.ts";
import { AdminCommand } from "../../types/command.types.ts";
import type { SlashInteraction } from "../../types/interaction.types.ts";
import { DisplayUtils } from "../../utils/display.utils.ts";
import { DurationUtils } from "../../utils/duration.utils.ts";
import { HoldUtils } from "../../utils/hold.utils.ts";
import { QueueUtils } from "../../utils/queue.utils.ts";
import { escapeMarkdown, queueMention, queuesMention } from "../../utils/string.utils.ts";

const HISTORY_MINUTES = 7n * 24n * 60n;

export class WaitlistCommand extends AdminCommand {
	static readonly ID = "waitlist";

	waitlist_get = WaitlistCommand.waitlist_get;
	waitlist_set = WaitlistCommand.waitlist_set;
	waitlist_check_channel = WaitlistCommand.waitlist_check_channel;
	waitlist_holds = WaitlistCommand.waitlist_holds;
	waitlist_hold_role = WaitlistCommand.waitlist_hold_role;
	waitlist_hold_history = WaitlistCommand.waitlist_hold_history;
	waitlist_end_hold = WaitlistCommand.waitlist_end_hold;

	data = new SlashCommandBuilder()
		.setName(WaitlistCommand.ID)
		.setDescription("Manage calls, ready checks, long queue notes and holds")
		.addSubcommand(subcommand => subcommand
			.setName("get")
			.setDescription("Show the current settings"))
		.addSubcommand(subcommand => {
			subcommand.setName("set").setDescription("Change settings for one or more queues");
			Object.values(WaitlistCommand.SET_OPTIONS).forEach(option => option.addToCommand(subcommand));
			return subcommand;
		})
		.addSubcommand(subcommand => {
			subcommand.setName("check-channel").setDescription("Choose where ready checks go if someone blocks DMs");
			Object.values(WaitlistCommand.CHECK_CHANNEL_OPTIONS).forEach(option => option.addToCommand(subcommand));
			return subcommand;
		})
		.addSubcommand(subcommand => {
			subcommand.setName("holds").setDescription("Change how holds work in every queue");
			Object.values(WaitlistCommand.HOLDS_OPTIONS).forEach(option => option.addToCommand(subcommand));
			return subcommand;
		})
		.addSubcommand(subcommand => {
			subcommand.setName("hold-role").setDescription("Choose a role to ping when someone presses I need hold in a queue");
			Object.values(WaitlistCommand.HOLD_ROLE_OPTIONS).forEach(option => option.addToCommand(subcommand));
			return subcommand;
		})
		.addSubcommand(subcommand => subcommand
			.setName("hold-history")
			.setDescription("Show who has used holds in the last 7 days"))
		.addSubcommand(subcommand => {
			subcommand.setName("end-hold").setDescription("End someone's hold");
			Object.values(WaitlistCommand.END_HOLD_OPTIONS).forEach(option => option.addToCommand(subcommand));
			return subcommand;
		});

	// ====================================================================
	//                           /waitlist get
	// ====================================================================

	static async waitlist_get(inter: SlashInteraction) {
		const { holdMinutes, maxHolds, holdIntervalMinutes, readyCheckChannelId } = inter.store.dbGuild();
		const lines = inter.store.dbQueues().map(queue => {
			const parts = [
				`${queue.callTimeoutMinutes} min to answer a call`,
				queue.readyCheckMinutes
					? `ready check every ${queue.readyCheckMinutes} min (${queue.readyCheckAnswerMinutes} min to answer, ${queue.readyCheckAttempts === 1n ? "1 chance" : `${queue.readyCheckAttempts} chances`})`
					: "no ready checks",
			];
			const limits = compact([
				queue.longQueueSize && `over ${queue.longQueueSize} waiting`,
				queue.longQueueWaitMinutes && `longest wait over ${DurationUtils.format(queue.longQueueWaitMinutes)}`,
			]);
			if (limits.length) parts.push(`long queue note when ${limits.join(" or ")}`);
			if (queue.holdRoleId) parts.push(`I need hold pings ${roleMention(queue.holdRoleId)}`);
			return `- ${queueMention(queue)}: ${parts.join(", ")}`;
		});
		lines.push(maxHolds
			? `- ${bold("Holds")}: ${holdMinutes} minutes, ${maxHolds} per person every ${DurationUtils.format(holdIntervalMinutes)}`
			: `- ${bold("Holds")}: off`);
		lines.push(`- ${bold("Ready checks when DMs are blocked")}: ${readyCheckChannelId ? channelMention(readyCheckChannelId) : "the queue's channel"}`);
		await inter.respond({ content: lines.join("\n").substring(0, 2000) });
	}

	// ====================================================================
	//                           /waitlist set
	// ====================================================================

	static readonly SET_OPTIONS = {
		queues: new QueuesOption({ required: true, description: "Queue(s) to change" }),
		callTimeout: new WaitlistNumberOption({ id: "call_timeout", minValue: 1, description: "Minutes to answer a call" }),
		readyCheckEvery: new WaitlistNumberOption({ id: "ready_check_every", minValue: 0, description: "Minutes without using the bot before a ready check (0 = off)" }),
		readyCheckAnswer: new WaitlistNumberOption({ id: "ready_check_answer", minValue: 1, description: "Minutes to answer a ready check" }),
		readyCheckAttempts: new WaitlistNumberOption({ id: "ready_check_attempts", minValue: 1, description: "Chances to answer before being removed, 1 to 10 (1 = removed after the first miss)" }),
		longQueueOver: new WaitlistNumberOption({ id: "long_queue_over", minValue: 0, description: "Show the long queue note when more than this many are waiting (0 = off)" }),
		longQueueWait: new WaitlistTextOption({ id: "long_queue_wait", description: "Show the note when the longest wait is over this, like 2h 30m (0 = off)" }),
		longQueueNote: new WaitlistTextOption({ id: "long_queue_note", description: "Extra note shown only while the queue is long" }),
	};

	static async waitlist_set(inter: SlashInteraction) {
		const options = WaitlistCommand.SET_OPTIONS;
		const queues = await options.queues.get(inter);
		const toBigInt = (value: number) => (isNil(value) ? undefined : BigInt(value));

		const waitText = options.longQueueWait.get(inter);
		const longQueueWaitMinutes = isNil(waitText) ? undefined : DurationUtils.parse(waitText);
		if (longQueueWaitMinutes === null) {
			await inter.respond("I couldn't read `long_queue_wait`. Try something like `2h 30m`, `90m` or `3h`. Nothing was changed.");
			return;
		}

		const update: Partial<DbQueue> = omitBy({
			callTimeoutMinutes: toBigInt(options.callTimeout.get(inter)),
			readyCheckMinutes: toBigInt(options.readyCheckEvery.get(inter)),
			readyCheckAnswerMinutes: toBigInt(options.readyCheckAnswer.get(inter)),
			readyCheckAttempts: toBigInt(options.readyCheckAttempts.get(inter)),
			longQueueSize: toBigInt(options.longQueueOver.get(inter)),
			longQueueWaitMinutes,
			longQueueNote: options.longQueueNote.get(inter)?.trim().substring(0, 300),
		}, isNil);
		if (!Object.keys(update).length) {
			await inter.respond("Choose at least one setting to change.");
			return;
		}

		if (update.readyCheckAttempts > 10n) {
			await inter.respond("`ready_check_attempts` can be 1 to 10. Nothing was changed.");
			return;
		}

		// 0 turns a setting off
		if (update.readyCheckMinutes === 0n) update.readyCheckMinutes = null;
		if (update.longQueueSize === 0n) update.longQueueSize = null;
		if (update.longQueueWaitMinutes === 0n) update.longQueueWaitMinutes = null;

		const after = queues.map(queue => ({ ...queue, ...update }));
		const hasLimit = (queue: DbQueue) => Boolean(queue.longQueueSize || queue.longQueueWaitMinutes);
		const isSettingNote = update.longQueueSize || update.longQueueWaitMinutes || update.longQueueNote;
		if (isSettingNote && after.some(queue => !hasLimit(queue) || !queue.longQueueNote)) {
			await inter.respond("A long queue note needs `long_queue_note`, and either `long_queue_over` or `long_queue_wait`. Nothing was changed.");
			return;
		}

		const { updatedQueues } = await QueueUtils.updateQueues(inter.store, queues, update);
		await inter.respond(`Updated ${queuesMention(updatedQueues)}. Use \`/waitlist get\` to see the settings.`, true);
	}

	// ====================================================================
	//                       /waitlist check-channel
	// ====================================================================

	static readonly CHECK_CHANNEL_OPTIONS = {
		channel: new WaitlistChannelOption({ description: "Leave blank to use each queue's own channel" }),
	};

	static async waitlist_check_channel(inter: SlashInteraction) {
		const selected = WaitlistCommand.CHECK_CHANNEL_OPTIONS.channel.get(inter);
		if (selected) {
			const channel = await inter.store.jsChannel(selected.id) as GuildTextBasedChannel;
			const me = await inter.guild.members.fetchMe();
			if (!channel?.permissionsFor(me)?.has([PermissionFlagsBits.ViewChannel, PermissionFlagsBits.SendMessages])) {
				await inter.respond(`I can't post in ${channelMention(selected.id)}. Give me View Channel and Send Messages there, then try again.`);
				return;
			}
		}
		inter.store.dbGuild(); // make sure the row exists
		db.update(GUILD_TABLE).set({ readyCheckChannelId: selected?.id ?? null })
			.where(eq(GUILD_TABLE.guildId, inter.store.guild.id)).run();
		await inter.respond(selected
			? `If someone blocks DMs, their ready check now goes in ${channelMention(selected.id)}. Make sure everyone who queues can see it.`
			: "If someone blocks DMs, their ready check goes in the queue's own channel.", true);
	}

	// ====================================================================
	//                           /waitlist holds
	// ====================================================================

	static readonly HOLDS_OPTIONS = {
		maxHolds: new WaitlistNumberOption({ id: "max_holds", minValue: 0, description: "Holds each person gets per interval (0 = off)" }),
		interval: new WaitlistTextOption({ id: "interval", description: "How long until a used hold comes back, like 12h or 3d (up to 30 days)" }),
		minutes: new WaitlistNumberOption({ id: "minutes", minValue: 1, description: "How long one hold lasts" }),
	};

	static async waitlist_holds(inter: SlashInteraction) {
		const maxHolds = WaitlistCommand.HOLDS_OPTIONS.maxHolds.get(inter);
		const intervalText = WaitlistCommand.HOLDS_OPTIONS.interval.get(inter);
		const minutes = WaitlistCommand.HOLDS_OPTIONS.minutes.get(inter);
		if (isNil(maxHolds) && isNil(intervalText) && isNil(minutes)) {
			await inter.respond("Choose at least one setting to change.");
			return;
		}
		const interval = isNil(intervalText) ? undefined : DurationUtils.parse(intervalText);
		// Used holds are kept for 30 days, so a longer interval couldn't be counted
		if (interval === null || interval === 0n || interval > 30n * 24n * 60n) {
			await inter.respond("`interval` needs to be a time up to 30 days, like `12h`, `24h` or `3d`. Nothing was changed.");
			return;
		}
		inter.store.dbGuild(); // make sure the row exists
		db.update(GUILD_TABLE).set({
			...(isNil(maxHolds) ? {} : { maxHolds: BigInt(maxHolds) }),
			...(isNil(interval) ? {} : { holdIntervalMinutes: interval }),
			...(isNil(minutes) ? {} : { holdMinutes: BigInt(minutes) }),
		}).where(eq(GUILD_TABLE.guildId, inter.store.guild.id)).run();
		if (maxHolds === 0) {
			uniq(HoldUtils.getRecentHolds(inter.store.guild.id, HISTORY_MINUTES).filter(hold => hold.active).map(hold => hold.userId))
				.forEach(userId => HoldUtils.endHold(inter.store, userId));
		}

		DisplayUtils.requestDisplaysUpdate({ store: inter.store, queueIds: inter.store.dbQueues().map(queue => queue.id) });
		const guild = inter.store.dbGuild();
		await inter.respond(guild.maxHolds
			? `Holds last ${guild.holdMinutes} minutes, and each person gets ${guild.maxHolds} every ${DurationUtils.format(guild.holdIntervalMinutes)}.`
			: "Holds are off.", true);
	}

	// ====================================================================
	//                          /waitlist hold-role
	// ====================================================================

	static readonly HOLD_ROLE_OPTIONS = {
		queues: new QueuesOption({ required: true, description: "Queue(s) to change" }),
		role: new WaitlistRoleOption({ description: "Leave blank to stop pinging a role" }),
	};

	static async waitlist_hold_role(inter: SlashInteraction) {
		const queues = await WaitlistCommand.HOLD_ROLE_OPTIONS.queues.get(inter);
		const role = WaitlistCommand.HOLD_ROLE_OPTIONS.role.get(inter);
		if (role?.id === inter.guild.id) {
			await inter.respond("I won't ping everyone for a hold. Choose another role. Nothing was changed.");
			return;
		}
		const { updatedQueues } = await QueueUtils.updateQueues(inter.store, queues, { holdRoleId: role?.id ?? null });
		if (!role) {
			await inter.respond(`I need hold won't ping a role in ${queuesMention(updatedQueues)}.`, true);
			return;
		}

		// Discord shows the mention but notifies nobody unless one of these is true
		const me = await inter.guild.members.fetchMe();
		const canPing = role.mentionable || (inter.channel as GuildTextBasedChannel).permissionsFor(me)?.has(PermissionFlagsBits.MentionEveryone);
		await inter.respond(`I need hold now pings ${roleMention(role.id)} in ${queuesMention(updatedQueues)}.` + (canPing
			? ""
			: `\n${bold("The ping won't notify anyone yet.")} In Server Settings > Roles, turn on "Allow anyone to @mention this role" for it, or give me the "Mention @everyone, @here, and All Roles" permission.`), true);
	}

	// ====================================================================
	//                        /waitlist hold-history
	// ====================================================================

	static async waitlist_hold_history(inter: SlashInteraction) {
		const byUser = groupBy(HoldUtils.getRecentHolds(inter.store.guild.id, HISTORY_MINUTES), hold => hold.userId);
		const lines = sortBy(Object.entries(byUser), ([, holds]) => -holds.length).map(([userId, holds]) =>
			`- ${userMention(userId)}: ${holds.length}, for ${uniq(holds.map(hold => userMention(hold.coveredUserId))).join(", ")}` +
			(holds.some(hold => hold.active) ? " (holding now)" : "")
		);
		await inter.respond({ content: lines.join("\n").substring(0, 2000) || "Nobody has used a hold in the last 7 days." } as InteractionReplyOptions);
	}

	// ====================================================================
	//                          /waitlist end-hold
	// ====================================================================

	static readonly END_HOLD_OPTIONS = {
		user: new UserOption({ required: true, description: "Whose hold to end" }),
	};

	static async waitlist_end_hold(inter: SlashInteraction) {
		const user = WaitlistCommand.END_HOLD_OPTIONS.user.get(inter);
		const ended = HoldUtils.endHold(inter.store, user.id);
		await inter.respond(ended ? `Ended ${userMention(user.id)}'s hold.` : `${escapeMarkdown(user.username)} isn't holding for anyone.`, ended);
	}
}
