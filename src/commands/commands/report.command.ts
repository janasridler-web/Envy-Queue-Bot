import { SlashCommandBuilder } from "discord.js";

import { EveryoneCommand } from "../../types/command.types.ts";
import type { SlashInteraction } from "../../types/interaction.types.ts";
import { GuildBlacklistUtils } from "../../utils/guild-blacklist.utils.ts";

export class ReportCommand extends EveryoneCommand {
	static readonly ID = "report";
	deferResponse = false; // a form has to be the first response

	report = ReportCommand.report;

	data = new SlashCommandBuilder()
		.setName(ReportCommand.ID)
		.setDescription("Report a player who should be on the guild's blacklist");

	// ====================================================================
	//                           /report
	// ====================================================================

	static async report(inter: SlashInteraction) {
		await GuildBlacklistUtils.openReportForm(inter);
	}
}
