import {
	bold,
	channelMention,
	type GuildTextBasedChannel,
	type InteractionReplyOptions,
	PermissionFlagsBits,
	SlashCommandBuilder,
	userMention,
} from "discord.js";
import { eq } from "drizzle-orm";
import { compact, groupBy, isNil, omitBy, sortBy, uniq } from "lodash-es";

import { db } from "../../db/db.ts";
import { type DbQueue, GUILD_TABLE } from "../../db/schema.ts";
import { UserOption } from "../../options/base-option.ts";
import { QueuesOption } from "../../options/options/queues.option.ts";
import { WaitlistChannelOption, WaitlistNumberOption, WaitlistTextOption } from "../../options/options/waitlist.options.ts";
import { AdminCommand } from "../../types/command.types.ts";
import type { SlashInteraction } from "../../types/interaction.types.ts";
import { DisplayUtils } from "../../utils/display.utils.ts";
import { HoldUtils } from "../../utils/hold.utils.ts";
import { LongQueueUtils } from "../../utils/long-queue.utils.ts";
import { QueueUtils } from "../../utils/queue.utils.ts";
import { escapeMarkdown, queueMention, queuesMention } from "../../utils/string.utils.ts";

export class WaitlistCommand extends AdminCommand {
	static readonly ID = "waitlist";

	waitlist_get = WaitlistCommand.waitlist_get;
	waitlist_set = WaitlistCommand.waitlist_set;
	waitlist_check_channel = WaitlistCommand.waitlist_check_channel;
	waitlist_holds = WaitlistCommand.waitlist_holds;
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
			subcommand.setName("holds").setDescription("Change how \"Holding for someone\" works in every queue");
			Object.values(WaitlistCommand.HOLDS_OPTIONS).forEach(option => option.addToCommand(subcommand));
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
		const { holdMinutes, holdsPerDay, readyCheckChannelId } = inter.store.dbGuild();
		const lines = inter.store.dbQueues().map(queue => {
			const parts = [
				`${queue.callTimeoutMinutes} min to answer a call`,
				queue.readyCheckMinutes
					? `ready check every ${queue.readyCheckMinutes} min (${queue.readyCheckAnswerMinutes} min to answer)`
					: "no ready checks",
			];
			const limits = compact([
				queue.longQueueSize && `over ${queue.longQueueSize} waiting`,
				queue.longQueueWaitMinutes && `longest wait over ${LongQueueUtils.formatWait(queue.longQueueWaitMinutes)}`,
			]);
			if (limits.length) parts.push(`long queue note when ${limits.join(" or ")}`);
			return `- ${queueMention(queue)}: ${parts.join(", ")}`;
		});
		lines.push(holdsPerDay
			? `- ${bold("Holds")}: ${holdMinutes} minutes, ${holdsPerDay} per person in 24 hours`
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
		longQueueOver: new WaitlistNumberOption({ id: "long_queue_over", minValue: 0, description: "Show the long queue note when more than this many are waiting (0 = off)" }),
		longQueueWait: new WaitlistTextOption({ id: "long_queue_wait", description: "Show the note when the longest wait is over this, like 2h 30m (0 = off)" }),
		longQueueNote: new WaitlistTextOption({ id: "long_queue_note", description: "Extra note shown only while the queue is long" }),
	};

	static async waitlist_set(inter: SlashInteraction) {
		const options = WaitlistCommand.SET_OPTIONS;
		const queues = await options.queues.get(inter);
		const toBigInt = (value: number) => (isNil(value) ? undefined : BigInt(value));

		const waitText = options.longQueueWait.get(inter);
		const longQueueWaitMinutes = isNil(waitText) ? undefined : LongQueueUtils.parseWait(waitText);
		if (longQueueWaitMinutes === null) {
			await inter.respond("I couldn't read `long_queue_wait`. Try something like `2h 30m`, `90m` or `3h`. Nothing was changed.");
			return;
		}

		const update: Partial<DbQueue> = omitBy({
			callTimeoutMinutes: toBigInt(options.callTimeout.get(inter)),
			readyCheckMinutes: toBigInt(options.readyCheckEvery.get(inter)),
			readyCheckAnswerMinutes: toBigInt(options.readyCheckAnswer.get(inter)),
			longQueueSize: toBigInt(options.longQueueOver.get(inter)),
			longQueueWaitMinutes,
			longQueueNote: options.longQueueNote.get(inter)?.trim().substring(0, 300),
		}, isNil);
		if (!Object.keys(update).length) {
			await inter.respond("Choose at least one setting to change.");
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
		perDay: new WaitlistNumberOption({ id: "per_day", minValue: 0, description: "Holds per person in 24 hours (0 = off)" }),
		minutes: new WaitlistNumberOption({ id: "minutes", minValue: 1, description: "How long one hold lasts" }),
	};

	static async waitlist_holds(inter: SlashInteraction) {
		const perDay = WaitlistCommand.HOLDS_OPTIONS.perDay.get(inter);
		const minutes = WaitlistCommand.HOLDS_OPTIONS.minutes.get(inter);
		if (isNil(perDay) && isNil(minutes)) {
			await inter.respond("Choose at least one setting to change.");
			return;
		}
		inter.store.dbGuild(); // make sure the row exists
		db.update(GUILD_TABLE).set({
			...(isNil(perDay) ? {} : { holdsPerDay: BigInt(perDay) }),
			...(isNil(minutes) ? {} : { holdMinutes: BigInt(minutes) }),
		}).where(eq(GUILD_TABLE.guildId, inter.store.guild.id)).run();
		if (perDay === 0) {
			uniq(HoldUtils.getRecentHolds(inter.store.guild.id, 1n).filter(hold => hold.active).map(hold => hold.userId))
				.forEach(userId => HoldUtils.endHold(inter.store, userId));
		}

		DisplayUtils.requestDisplaysUpdate({ store: inter.store, queueIds: inter.store.dbQueues().map(queue => queue.id) });
		const guild = inter.store.dbGuild();
		await inter.respond(guild.holdsPerDay
			? `Holds last ${guild.holdMinutes} minutes, and each person gets ${guild.holdsPerDay} in 24 hours.`
			: "Holds are off.", true);
	}

	// ====================================================================
	//                        /waitlist hold-history
	// ====================================================================

	static async waitlist_hold_history(inter: SlashInteraction) {
		const byUser = groupBy(HoldUtils.getRecentHolds(inter.store.guild.id, 7n), hold => hold.userId);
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
