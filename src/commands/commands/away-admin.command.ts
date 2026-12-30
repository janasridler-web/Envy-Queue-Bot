import { channelMention, type GuildTextBasedChannel, PermissionFlagsBits, SlashCommandBuilder } from "discord.js";

import { UserOption } from "../../options/base-option.ts";
import { WaitlistChannelOption, WaitlistTextOption } from "../../options/options/waitlist.options.ts";
import { AdminCommand } from "../../types/command.types.ts";
import type { SlashInteraction } from "../../types/interaction.types.ts";
import { AwayUtils } from "../../utils/away.utils.ts";
import { AwayDateUtils } from "../../utils/away-date.utils.ts";

export class AwayAdminCommand extends AdminCommand {
	static readonly ID = "away-admin";

	away_admin_person = AwayAdminCommand.away_admin_person;
	away_admin_day = AwayAdminCommand.away_admin_day;
	away_admin_channel = AwayAdminCommand.away_admin_channel;

	data = new SlashCommandBuilder()
		.setName(AwayAdminCommand.ID)
		.setDescription("See who is away and when")
		.addSubcommand(subcommand => {
			subcommand.setName("person").setDescription("See when someone is away");
			Object.values(AwayAdminCommand.PERSON_OPTIONS).forEach(option => option.addToCommand(subcommand));
			return subcommand;
		})
		.addSubcommand(subcommand => {
			subcommand.setName("day").setDescription("See everyone who is away on a day");
			Object.values(AwayAdminCommand.DAY_OPTIONS).forEach(option => option.addToCommand(subcommand));
			return subcommand;
		})
		.addSubcommand(subcommand => {
			subcommand.setName("channel").setDescription("Choose the channel for the time away form");
			Object.values(AwayAdminCommand.CHANNEL_OPTIONS).forEach(option => option.addToCommand(subcommand));
			return subcommand;
		});

	// ====================================================================
	//                         /away-admin person
	// ====================================================================

	static readonly PERSON_OPTIONS = {
		user: new UserOption({ required: true, description: "Who to look up" }),
	};

	static async away_admin_person(inter: SlashInteraction) {
		await inter.respond(AwayUtils.getPersonReport(inter.guildId, AwayAdminCommand.PERSON_OPTIONS.user.get(inter)));
	}

	// ====================================================================
	//                           /away-admin day
	// ====================================================================

	static readonly DAY_OPTIONS = {
		date: new WaitlistTextOption({ id: "date", description: "Like 28 Dec or 2026-12-28. Leave blank for today" }),
	};

	static async away_admin_day(inter: SlashInteraction) {
		const text = AwayAdminCommand.DAY_OPTIONS.date.get(inter);
		const today = AwayDateUtils.today();
		let date: string;
		try {
			// Without a year, a day in the last month means the one that just passed
			date = text ? AwayDateUtils.parse(text, AwayDateUtils.addDays(today, -30)) : today;
		}
		catch (error) {
			await inter.respond((error as Error).message);
			return;
		}
		await inter.respond(AwayUtils.getDayReport(inter.guildId, date));
	}

	// ====================================================================
	//                         /away-admin channel
	// ====================================================================

	static readonly CHANNEL_OPTIONS = {
		channel: new WaitlistChannelOption({ description: "Leave blank to remove the form's message" }),
	};

	static async away_admin_channel(inter: SlashInteraction) {
		const selected = AwayAdminCommand.CHANNEL_OPTIONS.channel.get(inter);
		if (!selected) {
			await AwayUtils.setChannel(inter.store);
			await inter.respond("Removed the form's message. People can still use `/away add`.", true);
			return;
		}

		const channel = await inter.store.guild.channels.fetch(selected.id).catch(() => null) as GuildTextBasedChannel;
		const me = await inter.guild.members.fetchMe();
		const needed = [PermissionFlagsBits.ViewChannel, PermissionFlagsBits.SendMessages, PermissionFlagsBits.EmbedLinks];
		if (!channel?.permissionsFor(me)?.has(needed)) {
			await inter.respond(`I can't post in ${channelMention(selected.id)}. Give me View Channel, Send Messages and Embed Links there, then try again.`);
			return;
		}
		await AwayUtils.setChannel(inter.store, channel);
		await inter.respond(`The time away form is now in ${channelMention(selected.id)}.`, true);
	}
}
