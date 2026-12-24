import type { InteractionReplyOptions } from "discord.js";

import { BUTTONS } from "../buttons/buttons.loader.ts";
import { incrementGuildStat } from "../db/db-scheduled-tasks.ts";
import type { Handler } from "../types/handler.types.ts";
import type { BaseInteraction, ButtonInteraction } from "../types/interaction.types.ts";
import { AdminUtils } from "../utils/admin.utils.ts";
import { CallNextUtils } from "../utils/call-next.utils.ts";
import { HoldUtils } from "../utils/hold.utils.ts";
import { InteractionUtils } from "../utils/interaction.utils.ts";
import { ReadyCheckUtils } from "../utils/ready-check.utils.ts";

export class ButtonHandler implements Handler {
	private readonly inter: ButtonInteraction;

	constructor(inter: BaseInteraction) {
		this.inter = inter as ButtonInteraction;
	}

	async handle() {
		const button = BUTTONS.get(this.inter.customId);
		if (button) {
			if (button.deferResponse) {
				await this.inter.deferReply({ ephemeral: true });
			}

			this.inter.respond = (message: InteractionReplyOptions | string, log = false) => InteractionUtils.respond(this.inter, button.adminOnly, message, log);

			if (button.adminOnly) {
				AdminUtils.verifyIsAdmin(this.inter.store, this.inter.member);
			}

			incrementGuildStat(this.inter.guildId, "buttonsReceived");
			ReadyCheckUtils.markActive(this.inter.store, this.inter.user.id);
			await button.handle(this.inter);
		}
		else {
			await this.handleMessageButton();
		}
	}

	// Buttons on calls, holds and ready checks. Their ids carry the thing they belong to, like `call-accept:12`.
	private async handleMessageButton() {
		const [action, id] = this.inter.customId.split(":");
		this.inter.respond = (message: InteractionReplyOptions | string, log = false) => InteractionUtils.respond(this.inter, false, message, log);

		switch (action) {
			case CallNextUtils.ACCEPT_ID:
			case CallNextUtils.DECLINE_ID:
				await CallNextUtils.answer(this.inter, BigInt(id), action === CallNextUtils.ACCEPT_ID);
				break;
			case CallNextUtils.PUT_BACK_ID:
				await CallNextUtils.putBack(this.inter, BigInt(id));
				break;
			case HoldUtils.END_ID:
				await HoldUtils.handleEnd(this.inter);
				break;
			case HoldUtils.ANSWER_ID:
				await HoldUtils.answerRequest(this.inter, BigInt(id));
				break;
			case HoldUtils.CANCEL_REQUEST_ID:
				await HoldUtils.cancelRequest(this.inter, BigInt(id));
				break;
			case ReadyCheckUtils.HERE_ID:
			case ReadyCheckUtils.LEAVE_ID:
				await ReadyCheckUtils.handleAnswer(this.inter as any);
				return;
			default:
				return; // e.g. confirm and cancel, which are handled where they're sent
		}
		ReadyCheckUtils.markActive(this.inter.store, this.inter.user.id);
	}
}