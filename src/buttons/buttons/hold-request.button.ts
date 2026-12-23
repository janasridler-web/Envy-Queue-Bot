import { ButtonStyle } from "discord.js";

import { EveryoneButton } from "../../types/button.types.ts";
import type { ButtonInteraction } from "../../types/interaction.types.ts";
import { ButtonUtils } from "../../utils/button.utils.ts";
import { HoldUtils } from "../../utils/hold.utils.ts";

export class HoldRequestButton extends EveryoneButton {
	static readonly ID = "hold-request";

	customId = HoldRequestButton.ID;
	label = "I need hold";
	style = ButtonStyle.Primary;

	async handle(inter: ButtonInteraction) {
		const { queue } = await ButtonUtils.getButtonContext(inter);
		await HoldUtils.handleRequestButton(inter, queue);
	}
}
