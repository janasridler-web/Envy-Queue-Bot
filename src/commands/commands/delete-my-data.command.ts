import { SlashCommandBuilder } from "discord.js";
import { and, eq, or } from "drizzle-orm";

import { db } from "../../db/db.ts";
import {
	ACCEPTED_CALL_TABLE,
	ADMIN_TABLE,
	ARCHIVED_MEMBER_TABLE,
	AWAY_TABLE,
	APPLICATION_TABLE,
	BLACKLIST_ENTRY_TABLE,
	BLACKLIST_REMOVED_TABLE,
	BLACKLIST_REPORT_TABLE,
	BLACKLISTED_TABLE,
	CALL_DM_OFF_TABLE,
	HOLD_REQUEST_TABLE,
	HOLD_TABLE,
	MEMBER_TABLE,
	MISSED_TABLE,
	PERSON_LOG_TABLE,
	PRIORITIZED_TABLE,
	READY_CHECK_TABLE,
	WEBSITE_LOG_TABLE,
	WHITELISTED_TABLE,
} from "../../db/schema.ts";
import { EveryoneCommand } from "../../types/command.types.ts";
import { MemberRemovalReason } from "../../types/db.types.ts";
import type { SlashInteraction } from "../../types/interaction.types.ts";
import { MemberUtils } from "../../utils/member.utils.ts";

export class DeleteMyDataCommand extends EveryoneCommand {
	static readonly ID = "delete-my-data";

	delete_my_data = DeleteMyDataCommand.delete_my_data;

	data = new SlashCommandBuilder()
		.setName(DeleteMyDataCommand.ID)
		.setDescription("Permanently delete all of your data stored by Queue Bot, in every server");

	// ====================================================================
	//                           /delete-my-data
	// ====================================================================

	static async delete_my_data(inter: SlashInteraction) {
		const confirmed = await inter.promptConfirmOrCancel(
			"This will permanently remove you from all queues in every server and delete all data " +
			"Queue Bot stores about you (queue positions, messages, history, and any admin, whitelist, blacklist, or priority entries for you). " +
			"The guild's blacklist of players isn't changed. This cannot be undone."
		);
		if (!confirmed) {
			await inter.respond("Cancelled. No data was deleted.");
			return;
		}

		const userId = inter.user.id;

		// Remove from the current server's queues properly so displays and roles are updated
		await MemberUtils.deleteMembers({
			store: inter.store,
			queues: inter.store.dbQueues(),
			reason: MemberRemovalReason.Left,
			by: { userId },
			force: true,
		});

		db.transaction(() => {
			db.delete(MEMBER_TABLE).where(eq(MEMBER_TABLE.userId, userId)).run();
			db.delete(ARCHIVED_MEMBER_TABLE).where(eq(ARCHIVED_MEMBER_TABLE.userId, userId)).run();
			db.delete(ACCEPTED_CALL_TABLE).where(eq(ACCEPTED_CALL_TABLE.userId, userId)).run();
			db.delete(CALL_DM_OFF_TABLE).where(eq(CALL_DM_OFF_TABLE.userId, userId)).run();
			db.delete(AWAY_TABLE).where(eq(AWAY_TABLE.userId, userId)).run();
			db.delete(MISSED_TABLE).where(eq(MISSED_TABLE.userId, userId)).run();
			db.delete(READY_CHECK_TABLE).where(eq(READY_CHECK_TABLE.userId, userId)).run();
			db.delete(HOLD_REQUEST_TABLE).where(eq(HOLD_REQUEST_TABLE.userId, userId)).run();
			db.delete(PERSON_LOG_TABLE).where(or(eq(PERSON_LOG_TABLE.userId, userId), eq(PERSON_LOG_TABLE.otherId, userId))).run();
			db.delete(WEBSITE_LOG_TABLE).where(eq(WEBSITE_LOG_TABLE.userId, userId)).run();
			// What they reported stays, without who it was from
			db.select().from(BLACKLIST_REPORT_TABLE).where(eq(BLACKLIST_REPORT_TABLE.reporterId, userId)).all().filter(report => report.messageId)
				.forEach(({ messageId }) => db.update(BLACKLIST_ENTRY_TABLE).set({ reporterName: "Someone" }).where(eq(BLACKLIST_ENTRY_TABLE.messageId, messageId)).run());
			db.update(BLACKLIST_REPORT_TABLE).set({ reporterId: null, reporterName: "Someone" }).where(eq(BLACKLIST_REPORT_TABLE.reporterId, userId)).run();
			db.select().from(BLACKLIST_REPORT_TABLE).all().filter(report => report.witnesses.includes(userId))
				.forEach(({ id, witnesses }) => db.update(BLACKLIST_REPORT_TABLE).set({ witnesses: witnesses.filter(witness => witness !== userId) }).where(eq(BLACKLIST_REPORT_TABLE.id, id)).run());
			// Players who are still on the blacklist stay linked to their account
			db.select().from(BLACKLIST_REMOVED_TABLE).all().filter(removed => removed.userIds.includes(userId))
				.forEach(({ id, userIds }) => db.update(BLACKLIST_REMOVED_TABLE).set({ userIds: userIds.filter(other => other !== userId) }).where(eq(BLACKLIST_REMOVED_TABLE.id, id)).run());
			// Without the row, it would be read from Discord again
			db.update(APPLICATION_TABLE).set({ answer: null, username: null }).where(eq(APPLICATION_TABLE.userId, userId)).run();
			db.delete(HOLD_TABLE).where(or(eq(HOLD_TABLE.userId, userId), eq(HOLD_TABLE.coveredUserId, userId))).run();
			db.delete(ADMIN_TABLE).where(and(eq(ADMIN_TABLE.subjectId, userId), eq(ADMIN_TABLE.isRole, false))).run();
			db.delete(BLACKLISTED_TABLE).where(and(eq(BLACKLISTED_TABLE.subjectId, userId), eq(BLACKLISTED_TABLE.isRole, false))).run();
			db.delete(WHITELISTED_TABLE).where(and(eq(WHITELISTED_TABLE.subjectId, userId), eq(WHITELISTED_TABLE.isRole, false))).run();
			db.delete(PRIORITIZED_TABLE).where(and(eq(PRIORITIZED_TABLE.subjectId, userId), eq(PRIORITIZED_TABLE.isRole, false))).run();
		});

		await inter.respond("All of your data has been deleted. Database backups are automatically purged within 7 days.");
	}
}
