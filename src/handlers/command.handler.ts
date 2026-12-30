import { type InteractionReplyOptions } from "discord.js";

import { COMMANDS } from "../commands/commands.loader.ts";
import { incrementGuildStat } from "../db/db-scheduled-tasks.ts";
import type { Handler } from "../types/handler.types.ts";
import type { BaseInteraction, SlashInteraction } from "../types/interaction.types.ts";
import { AdminUtils } from "../utils/admin.utils.ts";
import { InteractionUtils } from "../utils/interaction.utils.ts";
import { PersonLogUtils } from "../utils/person-log.utils.ts";
import { ReadyCheckUtils } from "../utils/ready-check.utils.ts";
import { Parser } from "../utils/message-utils/parser.ts";

export class CommandHandler implements Handler {
	private readonly inter: SlashInteraction;

	constructor(inter: BaseInteraction) {
		this.inter = inter as SlashInteraction;
		this.inter.parser = new Parser(this.inter);
	}

	async handle() {
		const subcommandName = (this.inter.options as any)._subcommand;
		const fullCommandName = `${this.inter.commandName}${subcommandName ? `_${subcommandName}` : ""}`.replace(/-/g, "_");
		const command = COMMANDS.get(this.inter.commandName);

		if (command && fullCommandName in command) {
			this.inter.promptConfirmOrCancel = (message: string) => InteractionUtils.promptConfirmOrCancel(this.inter, message);
			this.inter.respond = (message: InteractionReplyOptions | string, log = false) => InteractionUtils.respond(this.inter, command.adminOnly, message, log);

			if (command.deferResponse) {
				await this.inter.deferReply({ ephemeral: true });
			}

			if (command.adminOnly) {
				AdminUtils.verifyIsAdmin(this.inter.store, this.inter.member);
			}

			incrementGuildStat(this.inter.guildId, "commandsReceived");
			ReadyCheckUtils.markActive(this.inter.store, this.inter.user.id);
			if (command.adminOnly) {
				this.inter.store.dbGuild(); // make sure the row exists
				PersonLogUtils.add(this.inter.guildId, this.inter.user.id, `Used /${this.inter.commandName}${subcommandName ? ` ${subcommandName}` : ""}`);
			}
			await (command as any)[fullCommandName](this.inter);
		}
		else {
			throw new Error(`Could not find ${fullCommandName}()`);
		}
	}
}