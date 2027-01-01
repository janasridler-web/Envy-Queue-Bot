import type { InteractionReplyOptions } from "discord.js";

import { AwayModal } from "../modals/away.modal.ts";
import { BlacklistModal } from "../modals/blacklist.modal.ts";
import { CallNextModal } from "../modals/call-next.modal.ts";
import { HoldRequestModal } from "../modals/hold-request.modal.ts";
import { JoinModal } from "../modals/join.modal.ts";
import type { Handler } from "../types/handler.types.ts";
import type { BaseInteraction, ModalInteraction } from "../types/interaction.types.ts";
import { InteractionUtils } from "../utils/interaction.utils.ts";

export class ModalHandler implements Handler {
	private readonly inter: ModalInteraction;

	constructor(inter: BaseInteraction) {
		this.inter = inter as any as ModalInteraction;
	}

	async handle() {
		this.inter.respond = (message: InteractionReplyOptions | string, log = false) => InteractionUtils.respond(this.inter, false, message, log);

		if (this.inter.customId.startsWith(JoinModal.ID)) {
			await JoinModal.handle(this.inter);
		}
		else if (this.inter.customId.startsWith(CallNextModal.ID)) {
			await CallNextModal.handle(this.inter);
		}
		else if (this.inter.customId.startsWith(HoldRequestModal.ID)) {
			await HoldRequestModal.handle(this.inter);
		}
		else if (this.inter.customId.startsWith(AwayModal.ID)) {
			await AwayModal.handle(this.inter);
		}
		else if (this.inter.customId.startsWith(BlacklistModal.APPROVE_ID)) {
			await BlacklistModal.handleApproval(this.inter);
		}
		else if (this.inter.customId.startsWith(BlacklistModal.DECLINE_ID)) {
			await BlacklistModal.handleDecline(this.inter);
		}
		else if (this.inter.customId.startsWith(BlacklistModal.ID)) {
			await BlacklistModal.handle(this.inter);
		}
	}
}