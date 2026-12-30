import { SlashCommandBuilder } from "discord.js";

import { EveryoneCommand } from "../../types/command.types.ts";
import type { SlashInteraction } from "../../types/interaction.types.ts";
import { AwayUtils } from "../../utils/away.utils.ts";

export class AwayCommand extends EveryoneCommand {
	static readonly ID = "away";
	deferResponse = false; // a form has to be the first response

	away_add = AwayCommand.away_add;
	away_list = AwayCommand.away_list;

	data = new SlashCommandBuilder()
		.setName(AwayCommand.ID)
		.setDescription("Tell the admins when you'll be away for a while")
		.addSubcommand(subcommand => subcommand
			.setName("add")
			.setDescription("Fill in when you're leaving, when you'll be back and how active you'll be"))
		.addSubcommand(subcommand => subcommand
			.setName("list")
			.setDescription("See, change or cancel your time away"));

	// ====================================================================
	//                           /away add
	// ====================================================================

	static async away_add(inter: SlashInteraction) {
		await AwayUtils.openForm(inter);
	}

	// ====================================================================
	//                           /away list
	// ====================================================================

	static async away_list(inter: SlashInteraction) {
		await inter.respond({ ...AwayUtils.getMine(inter.guildId, inter.user.id), ephemeral: true });
	}
}
