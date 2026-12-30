import { EmbedBuilder, SlashCommandBuilder, type Snowflake, userMention } from "discord.js";

import type { Store } from "../../db/store.ts";
import { AdminCommand } from "../../types/command.types.ts";
import type { SlashInteraction } from "../../types/interaction.types.ts";
import { StatisticsUtils } from "../../utils/statistics.utils.ts";
import { escapeMarkdown } from "../../utils/string.utils.ts";

const { TOP, TOP_CALL_DAYS, TOP_CHECK_DAYS } = StatisticsUtils;

export class AfkCommand extends AdminCommand {
	static readonly ID = "afk";

	afk_statistics = AfkCommand.afk_statistics;

	data = new SlashCommandBuilder()
		.setName(AfkCommand.ID)
		.setDescription("See who misses calls and ready checks")
		.addSubcommand(subcommand => subcommand
			.setName("statistics")
			.setDescription(`Top ${TOP} players by missed calls and by missed activity checks. Only you can see it`));

	// ====================================================================
	//                           /afk statistics
	// ====================================================================

	static async afk_statistics(inter: SlashInteraction) {
		const { store } = inter;
		const calls = StatisticsUtils.getTopMissedCalls(store.guild.id, TOP, TOP_CALL_DAYS);
		const checks = StatisticsUtils.getTopMissedChecks(store.guild.id, TOP, TOP_CHECK_DAYS);

		await inter.respond({
			embeds: [
				new EmbedBuilder()
					.setTitle("Missed calls")
					.setDescription(await AfkCommand.describe(store, calls, row => `${row.recent} in the last ${TOP_CALL_DAYS} days, ${row.total} all time`)),
				new EmbedBuilder()
					.setTitle(`Missed activity checks, last ${TOP_CHECK_DAYS} days`)
					.setDescription(await AfkCommand.describe(store, checks, row => `${row.total}`)),
			],
		});
	}

	private static async describe<T extends { userId: Snowflake }>(store: Store, rows: T[], format: (row: T) => string) {
		const lines = await Promise.all(rows.map(async (row, index) => {
			// Not store.jsMember(), which removes people who left the server from queues
			const jsMember = await store.guild.members.fetch(row.userId).catch(() => null);
			const name = jsMember ? ` (${escapeMarkdown(jsMember.user.username)})` : "";
			return `${index + 1}. ${userMention(row.userId)}${name}: ${format(row)}`;
		}));
		return lines.join("\n") || "None recorded yet.";
	}
}
