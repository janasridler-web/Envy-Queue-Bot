import cronstrue from "cronstrue";
import { channelMention, type Collection, EmbedBuilder, Role, SlashCommandBuilder } from "discord.js";
import { isNil, omitBy } from "lodash-es";

import { type DbQueue, type DbSchedule, SCHEDULE_TABLE } from "../../db/schema.ts";
import { CommandOption } from "../../options/options/command.option.ts";
import { CronOption } from "../../options/options/cron.option.ts";
import { CustomCronOption } from "../../options/options/custom-cron.option.ts";
import { MentionableOption } from "../../options/options/mentionable.option.ts";
import { MessageChannelOption } from "../../options/options/message-channel.option.ts";
import { PriorityOrderOption } from "../../options/options/priority-order.option.ts";
import { QueuesOption } from "../../options/options/queues.option.ts";
import { ReasonOption } from "../../options/options/reason.option.ts";
import { SchedulesOption } from "../../options/options/schedules.option.ts";
import { TimezoneOption } from "../../options/options/timezone.option.ts";
import { AdminCommand } from "../../types/command.types.ts";
import { Color, ScheduleCommand as ScheduleAction } from "../../types/db.types.ts";
import type { SlashInteraction } from "../../types/interaction.types.ts";
import { CustomError } from "../../utils/error.utils.ts";
import { SelectMenuTransactor } from "../../utils/message-utils/select-menu-transactor.ts";
import { toCollection } from "../../utils/misc.utils.ts";
import { DEFAULT_SCHEDULE_PRIORITY_ORDER } from "../../utils/schedule-priority.utils.ts";
import { ScheduleUtils } from "../../utils/schedule.utils.ts";
import { escapeMarkdown, mentionableMention, scheduleMention } from "../../utils/string.utils.ts";

export class ScheduleCommand extends AdminCommand {
	static readonly ID = "schedule";

	schedule_get = ScheduleCommand.schedule_get;
	schedule_add = ScheduleCommand.schedule_add;
	schedule_set = ScheduleCommand.schedule_set;
	schedule_reset = ScheduleCommand.schedule_reset;
	schedule_delete = ScheduleCommand.schedule_delete;
	schedule_help = ScheduleCommand.schedule_help;

	data = new SlashCommandBuilder()
		.setName(ScheduleCommand.ID)
		.setDescription("Manage scheduled commands")
		.addSubcommand(subcommand => {
			subcommand
				.setName("get")
				.setDescription("Get scheduled commands");
			Object.values(ScheduleCommand.GET_OPTIONS).forEach(option => option.addToCommand(subcommand));
			return subcommand;
		})
		.addSubcommand(subcommand => {
			subcommand
				.setName("add")
				.setDescription("Create a scheduled command");
			Object.values(ScheduleCommand.ADD_OPTIONS).forEach(option => option.addToCommand(subcommand));
			return subcommand;
		})
		.addSubcommand(subcommand => {
			subcommand
				.setName("set")
				.setDescription("Update a scheduled command");
			Object.values(ScheduleCommand.SET_OPTIONS).forEach(option => option.addToCommand(subcommand));
			return subcommand;
		})
		.addSubcommand(subcommand => {
			subcommand
				.setName("reset")
				.setDescription("Reset a scheduled command");
			Object.values(ScheduleCommand.RESET_OPTIONS).forEach(option => option.addToCommand(subcommand));
			return subcommand;
		})
		.addSubcommand(subcommand => {
			subcommand
				.setName("delete")
				.setDescription("Delete a scheduled command");
			Object.values(ScheduleCommand.DELETE_OPTIONS).forEach(option => option.addToCommand(subcommand));
			return subcommand;
		})
		.addSubcommand(subcommand => {
			subcommand
				.setName("help")
				.setDescription("Info about creating schedules");
			return subcommand;
		});

	// ====================================================================
	//                           /schedule get
	// ====================================================================

	static readonly GET_OPTIONS = {
		queues: new QueuesOption({ required: true, description: "Get schedules of specific queue(s)" }),
		command: new CommandOption({ description: "Filter by scheduled action" }),
		mentionable: new MentionableOption({ description: "Filter priority schedules by user or role" }),
	};

	static async schedule_get(inter: SlashInteraction, queues?: Collection<bigint, DbQueue>) {
		// Explicit queues are used by add/set/reset/delete to report the complete updated state.
		// Only a direct /schedule get should read the optional filters from the interaction.
		const directGet = !queues;
		queues = queues ?? await ScheduleCommand.GET_OPTIONS.queues.get(inter);
		const command = directGet ? ScheduleCommand.GET_OPTIONS.command.get(inter) : undefined;
		const mentionable = directGet ? ScheduleCommand.GET_OPTIONS.mentionable.get(inter) : undefined;
		const schedules = inter.store.dbSchedules().filter(schedule => queues.has(schedule.queueId)
			&& (!command || schedule.command === command)
			&& (!mentionable || (schedule.subjectId === mentionable.id && schedule.isRole === (mentionable instanceof Role))));

		if (!schedules.size) {
			await inter.respond("No scheduled commands found for the selected queues and filters.");
			return;
		}

		// One queue per embed, and split long lists so Discord's message limits are respected.
		for (const queue of queues.values()) {
			const entries = schedules.filter(schedule => schedule.queueId === queue.id);
			if (!entries.size) continue;
			const title = `${queue.name.slice(0, 200)} — Scheduled commands`;
			let page = "";
			for (const schedule of entries.values()) {
				const details = [
					`**#${schedule.id}\u2002${schedule.command}**`,
					`Schedule: \`${schedule.cron}\` (${cronstrue.toString(schedule.cron)})`,
					`Timezone: ${schedule.timezone ?? process.env.DEFAULT_SCHEDULE_TIMEZONE ?? "Server local time"}`,
				];
				if (schedule.subjectId) details.push(`Mentionable: ${mentionableMention(schedule)} (${schedule.isRole ? "role" : "user"})`);
				if (schedule.command === ScheduleAction.PrioritizeAdd) details.push(`Priority order: ${schedule.priorityOrder ?? DEFAULT_SCHEDULE_PRIORITY_ORDER}`);
				if (schedule.messageChannelId) details.push(`Message channel: ${channelMention(schedule.messageChannelId)}`);
				if (schedule.reason) details.push(`Reason: ${escapeMarkdown(schedule.reason.slice(0, 500))}${schedule.reason.length > 500 ? "…" : ""}`);
				const entry = details.join("\n");
				if (page && page.length + entry.length + 2 > 3900) {
					await inter.respond({ embeds: [new EmbedBuilder().setTitle(title).setColor(queue.color ?? Color.Indigo).setDescription(page)], ephemeral: true, allowedMentions: { parse: [] } });
					page = "";
				}
				page += `${page ? "\n\n" : ""}${entry}`;
			}
			if (page) await inter.respond({ embeds: [new EmbedBuilder().setTitle(title).setColor(queue.color ?? Color.Indigo).setDescription(page)], ephemeral: true, allowedMentions: { parse: [] } });
		}
	}

	// ====================================================================
	//                           /schedule add
	// ====================================================================

	static readonly ADD_OPTIONS = {
		queues: new QueuesOption({ required: true, description: "Queue(s) to create scheduled command for" }),
		command: new CommandOption({ required: true, description: "Command to schedule" }),
		cron: new CronOption({ required: true, description: "Cron schedule" }),
		customCron: new CustomCronOption({ description: "Custom cron schedule" }),
		timezone: new TimezoneOption({ description: "Timezone for the schedule" }),
		messageChannel: new MessageChannelOption({ description: "Channel to send command messages" }),
		reason: new ReasonOption({ description: "Reason for the schedule" }),
		mentionable: new MentionableOption({ description: "User or role for prioritize_add or prioritize_remove" }),
		priorityOrder: new PriorityOrderOption({ description: "Order for prioritize_add; lower orders go first" }),
	};

	static async schedule_add(inter: SlashInteraction) {
		const queues = await ScheduleCommand.ADD_OPTIONS.queues.get(inter);
		const mentionable = ScheduleCommand.ADD_OPTIONS.mentionable.get(inter);
		const priorityOrder = ScheduleCommand.ADD_OPTIONS.priorityOrder.get(inter);
		const schedule = {
			guildId: inter.guildId,
			command: ScheduleCommand.ADD_OPTIONS.command.get(inter),
			cron: ScheduleCommand.ADD_OPTIONS.cron.get(inter),
			...omitBy({
				timezone: await ScheduleCommand.ADD_OPTIONS.timezone.get(inter),
				messageChannelId: ScheduleCommand.ADD_OPTIONS.messageChannel.get(inter)?.id,
				reason: ScheduleCommand.ADD_OPTIONS.reason.get(inter),
				subjectId: mentionable?.id,
				isRole: mentionable ? mentionable instanceof Role : undefined,
				priorityOrder: priorityOrder == null ? undefined : BigInt(priorityOrder),
			}, isNil),
		};

		if (schedule.cron === "custom") {
			schedule.cron = ScheduleCommand.ADD_OPTIONS.customCron.get(inter);
			if (!schedule.cron) throw new CustomError({ message: "Enter custom_cron when selecting the Custom cron option." });
		}

		const {
			insertedSchedules,
			updatedQueueIds,
		} = ScheduleUtils.insertSchedules(inter.store, queues, schedule);

		await ScheduleCommand.respondWithSummary(inter, "Created", insertedSchedules);

		const updatedQueues = updatedQueueIds.map(queueId => inter.store.dbQueues().get(queueId));
		await this.schedule_get(inter, toCollection<bigint, DbQueue>("id", updatedQueues));
	}

	// ====================================================================
	//                           /schedule set
	// ====================================================================

	static readonly SET_OPTIONS = {
		schedules: new SchedulesOption({ required: true, description: "Scheduled commands to update" }),
		command: new CommandOption({ description: "Command to schedule" }),
		cron: new CronOption({ description: "Cron schedule" }),
		customCron: new CustomCronOption({ description: "Custom cron schedule" }),
		timezone: new TimezoneOption({ description: "Timezone for the schedule" }),
		messageChannel: new MessageChannelOption({ description: "Channel to send command messages" }),
		reason: new ReasonOption({ description: "Reason for the schedule" }),
		mentionable: new MentionableOption({ description: "User or role for prioritize_add or prioritize_remove" }),
		priorityOrder: new PriorityOrderOption({ description: "Order for prioritize_add; lower orders go first" }),
	};

	static async schedule_set(inter: SlashInteraction) {
		const schedules = await ScheduleCommand.SET_OPTIONS.schedules.get(inter);
		const mentionable = ScheduleCommand.SET_OPTIONS.mentionable.get(inter);
		const priorityOrder = ScheduleCommand.SET_OPTIONS.priorityOrder.get(inter);
		const scheduleUpdate = omitBy({
			command: ScheduleCommand.SET_OPTIONS.command.get(inter),
			cron: ScheduleCommand.SET_OPTIONS.cron.get(inter),
			timezone: await ScheduleCommand.SET_OPTIONS.timezone.get(inter),
			messageChannelId: ScheduleCommand.SET_OPTIONS.messageChannel.get(inter)?.id,
			reason: ScheduleCommand.SET_OPTIONS.reason.get(inter),
			subjectId: mentionable?.id,
			isRole: mentionable ? mentionable instanceof Role : undefined,
			priorityOrder: priorityOrder == null ? undefined : BigInt(priorityOrder),
		}, isNil);

		const customCron = ScheduleCommand.SET_OPTIONS.customCron.get(inter);
		if (scheduleUpdate.cron === "custom") {
			if (!customCron) throw new CustomError({ message: "Enter custom_cron when selecting the Custom cron option." });
			scheduleUpdate.cron = customCron;
		}
		else if (customCron) {
			throw new CustomError({ message: "Select Custom in cron to use custom_cron." });
		}
		if (!schedules.size || !Object.keys(scheduleUpdate).length) {
			await inter.respond("No schedules or changes were selected. Nothing was updated.");
			return;
		}

		const {
			updatedSchedules,
			updatedQueueIds,
		} = ScheduleUtils.updateSchedules(inter.store, schedules, scheduleUpdate);

		await ScheduleCommand.respondWithSummary(inter, "Updated", updatedSchedules);

		const updatedQueues = updatedQueueIds.map(queueId => inter.store.dbQueues().get(queueId));
		await this.schedule_get(inter, toCollection<bigint, DbQueue>("id", updatedQueues));
	}

	// ====================================================================
	//                           /schedule reset
	// ====================================================================

	static readonly RESET_OPTIONS = {
		schedules: new SchedulesOption({ required: true, description: "Scheduled commands to reset" }),
	};

	static async schedule_reset(inter: SlashInteraction) {
		const schedules = await ScheduleCommand.RESET_OPTIONS.schedules.get(inter);

		if (!schedules.size) {
			await inter.respond("No schedules selected. Nothing was reset.");
			return;
		}
		const selectMenuOptions = [
			{ name: TimezoneOption.ID, value: SCHEDULE_TABLE.timezone.name },
			{ name: MessageChannelOption.ID, value: SCHEDULE_TABLE.messageChannelId.name },
			{ name: ReasonOption.ID, value: SCHEDULE_TABLE.reason.name },
		];
		if (schedules.some(schedule => schedule.command === ScheduleAction.PrioritizeAdd)) {
			selectMenuOptions.push({ name: "priority_order (default 5; prioritize_add only)", value: SCHEDULE_TABLE.priorityOrder.name });
		}

		const selectMenuTransactor = new SelectMenuTransactor(inter);
		const propertiesToReset = await selectMenuTransactor.sendAndReceive("Schedule properties to reset", selectMenuOptions);
		if (!propertiesToReset?.length) return;
		const selected = selectMenuOptions.filter(option => propertiesToReset.includes(option.value));
		if (!selected.length) return;
		await selectMenuTransactor.updateWithResult("Schedule properties to reset", `Selected: ${selected.map(option => option.name).join(", ")}.`);

		const properties = new Set(selected.map(option => option.value));
		const common: Partial<DbSchedule> = {};
		if (properties.has(SCHEDULE_TABLE.timezone.name)) common.timezone = process.env.DEFAULT_SCHEDULE_TIMEZONE ?? null;
		if (properties.has(SCHEDULE_TABLE.messageChannelId.name)) common.messageChannelId = null;
		if (properties.has(SCHEDULE_TABLE.reason.name)) common.reason = null;
		const resetPriorityOrder = properties.has(SCHEDULE_TABLE.priorityOrder.name);

		const { updatedSchedules, updatedQueueIds } = ScheduleUtils.updateSchedules(inter.store, schedules, schedule => ({
			...common,
			...(resetPriorityOrder && schedule.command === ScheduleAction.PrioritizeAdd ? { priorityOrder: DEFAULT_SCHEDULE_PRIORITY_ORDER } : {}),
		}));
		await ScheduleCommand.respondWithSummary(inter, "Reset", updatedSchedules,
			resetPriorityOrder ? "Priority order applies only to prioritize_add schedules; targets, actions and cron expressions are retained." : undefined);
		if (updatedQueueIds.length) {
			const updatedQueues = updatedQueueIds.map(queueId => inter.store.dbQueues().get(queueId));
			await this.schedule_get(inter, toCollection<bigint, DbQueue>("id", updatedQueues));
		}
	}

	// ====================================================================
	//                           /schedule delete
	// ====================================================================

	static readonly DELETE_OPTIONS = {
		schedules: new SchedulesOption({ required: true, description: "Scheduled commands to delete" }),
	};

	static async schedule_delete(inter: SlashInteraction) {
		const schedules = await ScheduleCommand.DELETE_OPTIONS.schedules.get(inter);

		const {
			deletedSchedules,
			updatedQueueIds,
		} = ScheduleUtils.deleteSchedules(inter.guildId, schedules.map(sch => sch.id), inter.store);
		const updatedQueues = updatedQueueIds.map(queueId => inter.store.dbQueues().get(queueId));

		await ScheduleCommand.respondWithSummary(inter, "Deleted", deletedSchedules,
			deletedSchedules.some(schedule => schedule.subjectId) ? "Future executions are cancelled. Existing priority rules are not changed; use /prioritize delete to remove an active rule." : undefined);
		if (updatedQueues.length) await this.schedule_get(inter, toCollection<bigint, DbQueue>("id", updatedQueues));
	}

	// ====================================================================
	//                           /schedule help
	// ====================================================================

	static async schedule_help(inter: SlashInteraction) {
		const embeds = [
			new EmbedBuilder()
				.setTitle("Scheduled commands — administration")
				.setColor(Color.Indigo)
				.setDescription("Use recurring five-field cron schedules to automate actions on one or more queues. The shortest interval is one minute.")
				.addFields(
					{ name: "/schedule add", value: "Select queues, a command and a cron preset. For Custom, enter `custom_cron`. Set an optional timezone, message channel and reason." },
					{ name: "/schedule get", value: "Select queues to list their schedules, IDs, cron expressions, timezones and targets. Optionally filter by `command` or `mentionable`." },
					{ name: "/schedule set", value: "Select schedules by searchable ID or from suggestions (SOME shows up to 25; ALL selects all). Change any supplied fields. `mentionable` changes the target; `priority_order` applies only to prioritize_add. Changes apply to future runs, not active priority rules." },
					{ name: "/schedule reset", value: "Select schedules and then properties: timezone (default), message_channel (clear), reason (clear), or priority_order (back to 5, prioritize_add only). Required target, action and cron are retained; use set to change them." },
					{ name: "/schedule delete", value: "Delete the selected schedules and cancel future executions. Does not reverse actions already performed. To remove an active priority manually, use `/prioritize delete`." },
					{ name: "Supported actions", value: "clear, pull, show, shuffle, lock, unlock, prioritize_add, prioritize_remove" },
					{ name: "Queue display visibility", value: "Use /queues set with schedule_display_toggle:False to hide schedule descriptions on selected queue displays, or True to restore them. Hidden schedules continue running and remain visible in /schedule get." },
				),
			new EmbedBuilder()
				.setTitle("Scheduled prioritization")
				.setColor(Color.Gold)
				.addFields(
					{ name: "prioritize_add", value: "Select a `mentionable` (Discord role or user). Optional `priority_order` defaults to 5; lower numbers are served first. Existing rules are not overwritten. Use `/prioritize update` to edit an active rule." },
					{ name: "prioritize_remove", value: "Select the same role or user. Do not supply priority_order. Removes that target's rule only if a schedule added it, so priority set by an admin stays. Does not remove its queue members or Discord roles. Other priority rules remain effective." },
					{ name: "Example: daily VIP priority, Singapore time", value: "For both schedules select `queues:Trading`, `cron:Custom`, `timezone:asia/singapore`, `mentionable:@VIP`.\nAdd: `command:prioritize_add`, `custom_cron:0 9 * * *`, `priority_order:1`.\nRemove: `command:prioritize_remove`, `custom_cron:0 10 * * *`." },
					{ name: "Notes", value: "One target per schedule; create separate schedules for more targets. Recurring actions are independent; missed runs while offline are not replayed. Optional message_channel sends notifications only when a priority changes (no pings)." },
					{ name: "Cron examples", value: "`*/15 * * * *` — every 15 minutes\n`0 9 * * 1-5` — weekdays at 9 AM\n[More cron examples](https://crontab.guru/examples.html)" },
				),
		];
		await inter.respond({ embeds, ephemeral: true, allowedMentions: { parse: [] } });
	}

	private static async respondWithSummary(inter: SlashInteraction, action: string, schedules: DbSchedule[], note?: string) {
		let content = `${action} ${schedules.length} schedule${schedules.length === 1 ? "" : "s"}.`;
		for (const schedule of schedules) {
			const line = `\n- #${schedule.id}: ${scheduleMention(schedule)}`;
			if (content.length + line.length + (note?.length ?? 0) > 1800) {
				content += "\n… See /schedule get for the full list.";
				break;
			}
			content += line;
		}
		if (note) content += `\n\n${note}`;
		await inter.respond({ content, allowedMentions: { parse: [] } }, schedules.length > 0);
	}
}
