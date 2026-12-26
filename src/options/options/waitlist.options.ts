import { ChannelType } from "discord.js";

import { ChannelOption, IntegerOption, RoleOption, StringOption } from "../base-option.ts";

// Generic options for /waitlist. Pass `id` in the config.
export class WaitlistNumberOption extends IntegerOption {
	id = "number";
}

export class WaitlistTextOption extends StringOption {
	id = "text";
}

export class WaitlistChannelOption extends ChannelOption {
	id = "channel";
	channelTypes = [ChannelType.GuildText] as const;
}

export class WaitlistRoleOption extends RoleOption {
	id = "role";
}
