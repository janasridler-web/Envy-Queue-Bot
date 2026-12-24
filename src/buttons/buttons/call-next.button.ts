import { ButtonStyle } from "discord.js";

import { CallNextModal } from "../../modals/call-next.modal.ts";
import { EveryoneButton } from "../../types/button.types.ts";
import type { ButtonInteraction } from "../../types/interaction.types.ts";
import { ButtonUtils } from "../../utils/button.utils.ts";
import { CallNextUtils } from "../../utils/call-next.utils.ts";

export class CallNextButton extends EveryoneButton {
	static readonly ID = "call-next";
	deferResponse = false;

	customId = CallNextButton.ID;
	label = "Call Next";
	style = ButtonStyle.Primary;

	async handle(inter: ButtonInteraction) {
		const { queue } = await ButtonUtils.getButtonContext(inter);

		const { problem } = CallNextUtils.findNext(inter.store, queue, inter.member);
		if (problem) {
			await inter.respond({ content: problem, ephemeral: true });
			return;
		}

		await inter.showModal(CallNextModal.getModal(queue));
	}
}
