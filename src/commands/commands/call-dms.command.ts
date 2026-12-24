import { SlashCommandBuilder } from "discord.js";

import { EveryoneCommand } from "../../types/command.types.ts";
import type { SlashInteraction } from "../../types/interaction.types.ts";
import { CallNextUtils } from "../../utils/call-next.utils.ts";

export class CallDmsCommand extends EveryoneCommand {
	static readonly ID = "call-dms";

	call_dms_on = CallDmsCommand.call_dms_on;
	call_dms_off = CallDmsCommand.call_dms_off;

	data = new SlashCommandBuilder()
		.setName(CallDmsCommand.ID)
		.setDescription("Choose whether you get a DM when you're called from a queue")
		.addSubcommand(subcommand => subcommand
			.setName("on")
			.setDescription("Get a DM as well as the ping in the channel"))
		.addSubcommand(subcommand => subcommand
			.setName("off")
			.setDescription("Only get pinged in the channel"));

	// ====================================================================
	//                           /call-dms on
	// ====================================================================

	static async call_dms_on(inter: SlashInteraction) {
		CallNextUtils.setDms(inter.store, inter.user.id, true);
		await inter.respond("You'll get a DM when you're called, as well as the ping in the channel. Make sure you allow DMs from this server.");
	}

	// ====================================================================
	//                           /call-dms off
	// ====================================================================

	static async call_dms_off(inter: SlashInteraction) {
		CallNextUtils.setDms(inter.store, inter.user.id, false);
		await inter.respond("You won't get DMs when you're called. You'll still be pinged in the channel.");
	}
}
