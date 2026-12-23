import { bold, type InteractionReplyOptions, SlashCommandBuilder, userMention } from "discord.js";
import { eq } from "drizzle-orm";
import { groupBy, isNil, omitBy, sortBy, uniq } from "lodash-es";

import { db } from "../../db/db.ts";
import { type DbQueue, GUILD_TABLE } from "../../db/schema.ts";
import { UserOption } from "../../options/base-option.ts";
import { QueuesOption } from "../../options/options/queues.option.ts";
import { WaitlistNumberOption, WaitlistTextOption } from "../../options/options/waitlist.options.ts";
import { AdminCommand } from "../../types/command.types.ts";
import type { SlashInteraction } from "../../types/interaction.types.ts";
import { DisplayUtils } from "../../utils/display.utils.ts";
import { HoldUtils } from "../../utils/hold.utils.ts";
import { QueueUtils } from "../../utils/queue.utils.ts";
import { escapeMarkdown, queueMention, queuesMention } from "../../utils/string.utils.ts";

export class WaitlistCommand extends AdminCommand {
	static readonly ID = "waitlist";

	waitlist_get = WaitlistCommand.waitlist_get;
	waitlist_set = WaitlistCommand.waitlist_set;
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
		const { holdMinutes, holdsPerDay } = inter.store.dbGuild();
		const lines = inter.store.dbQueues().map(queue => {
			const parts = [
				`${queue.callTimeoutMinutes} min to answer a call`,
				queue.readyCheckMinutes
					? `ready check every ${queue.readyCheckMinutes} min (${queue.readyCheckAnswerMinutes} min to answer)`
					: "no ready checks",
			];
			if (queue.longQueueSize) parts.push(`long queue note over ${queue.longQueueSize}`);
			return `- ${queueMention(queue)}: ${parts.join(", ")}`;
		});
		lines.push(holdsPerDay
			? `- ${bold("Holds")}: ${holdMinutes} minutes, ${holdsPerDay} per person in 24 hours`
			: `- ${bold("Holds")}: off`);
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
		longQueueNote: new WaitlistTextOption({ id: "long_queue_note", description: "Extra note shown only while the queue is long" }),
	};

	static async waitlist_set(inter: SlashInteraction) {
		const options = WaitlistCommand.SET_OPTIONS;
		const queues = await options.queues.get(inter);
		const toBigInt = (value: number) => (isNil(value) ? undefined : BigInt(value));

		const update: Partial<DbQueue> = omitBy({
			callTimeoutMinutes: toBigInt(options.callTimeout.get(inter)),
			readyCheckMinutes: toBigInt(options.readyCheckEvery.get(inter)),
			readyCheckAnswerMinutes: toBigInt(options.readyCheckAnswer.get(inter)),
			longQueueSize: toBigInt(options.longQueueOver.get(inter)),
			longQueueNote: options.longQueueNote.get(inter)?.trim().substring(0, 300),
		}, isNil);
		if (!Object.keys(update).length) {
			await inter.respond("Choose at least one setting to change.");
			return;
		}

		// 0 turns a setting off
		if (update.readyCheckMinutes === 0n) update.readyCheckMinutes = null;
		if (update.longQueueSize === 0n) {
			update.longQueueSize = null;
			update.longQueueNote = null;
		}
		else if (update.longQueueSize || update.longQueueNote) {
			const incomplete = queues.filter(queue => !(update.longQueueSize ?? queue.longQueueSize) || !(update.longQueueNote ?? queue.longQueueNote));
			if (incomplete.size) {
				await inter.respond("A long queue note needs both `long_queue_over` and `long_queue_note`. Nothing was changed.");
				return;
			}
		}

		const { updatedQueues } = await QueueUtils.updateQueues(inter.store, queues, update);
		await inter.respond(`Updated ${queuesMention(updatedQueues)}. Use \`/waitlist get\` to see the settings.`, true);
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
