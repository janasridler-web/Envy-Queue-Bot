import { ButtonStyle } from "discord.js";

import { HoldRequestModal } from "../../modals/hold-request.modal.ts";
import { EveryoneButton } from "../../types/button.types.ts";
import type { ButtonInteraction } from "../../types/interaction.types.ts";
import { ButtonUtils } from "../../utils/button.utils.ts";
import { HoldUtils } from "../../utils/hold.utils.ts";

export class HoldRequestButton extends EveryoneButton {
	static readonly ID = "hold-request";
	deferResponse = false;

	customId = HoldRequestButton.ID;
	label = "I need hold";
	style = ButtonStyle.Primary;

	async handle(inter: ButtonInteraction) {
		const { queue } = await ButtonUtils.getButtonContext(inter);

		const problem = HoldUtils.findRequestProblem(inter.store, inter.user.id);
		if (problem) {
			await inter.respond({ content: problem, ephemeral: true });
			return;
		}

		await inter.showModal(HoldRequestModal.getModal(queue));
	}
}
