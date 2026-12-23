import { ButtonStyle } from "discord.js";

import { EveryoneButton } from "../../types/button.types.ts";
import type { ButtonInteraction } from "../../types/interaction.types.ts";
import { HoldUtils } from "../../utils/hold.utils.ts";

export class HoldButton extends EveryoneButton {
	static readonly ID = "hold";

	customId = HoldButton.ID;
	label = "Holding for someone";
	style = ButtonStyle.Secondary;

	async handle(inter: ButtonInteraction) {
		await HoldUtils.handleButton(inter);
	}
}
