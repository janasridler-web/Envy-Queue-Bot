import { bold, type GuildMember, type Snowflake } from "discord.js";
import { eq } from "drizzle-orm";

import { db } from "../db/db.ts";
import { ARCHIVED_MEMBER_TABLE, type DbArchivedMember, type DbQueue } from "../db/schema.ts";
import type { Store } from "../db/store.ts";
import { MemberRemovalReason } from "../types/db.types.ts";
import { DisplayUtils } from "./display.utils.ts";
import { GuildBlacklistUtils } from "./guild-blacklist.utils.ts";
import { MemberUtils } from "./member.utils.ts";
import { PersonLogUtils } from "./person-log.utils.ts";
import { PriorityUtils } from "./priority.utils.ts";
import { escapeMarkdown } from "./string.utils.ts";

// How long they stay under "Recently removed" on the website
const RECENT_MS = 2n * 60n * 60_000n;

/** Gives people who were removed their old spot back. */
export namespace RestoreUtils {
	/** People the bot removed in the last 2 hours for not answering, newest first. */
	export function getRemoved(store: Store): DbArchivedMember[] {
		return [...store.dbArchivedMembers().filter(member => member.missed && isRecent(member)).values()]
			.sort((a, b) => Number(b.archivedTime - a.archivedTime));
	}

	/** Also works for someone an admin removed, to undo that. Throws an error with the reason if it can't be done. */
	export async function restore(store: Store, archivedId: bigint) {
		const archived = store.dbArchivedMembers().get(archivedId);
		if (!archived || archived.reason !== MemberRemovalReason.Kicked || !isRecent(archived)) {
			throw new Error("They can't be restored any more.");
		}
		const queue = store.dbQueues().get(archived.queueId);
		if (!queue) throw new Error("That queue has been deleted.");
		const jsMember = await store.jsMember(archived.userId);
		if (!jsMember) throw new Error("They're no longer in the server.");
		await GuildBlacklistUtils.verifyAllowed(store, jsMember);

		// If they've joined again in the meantime, this moves them
		store.insertMember({
			guildId: store.guild.id,
			queueId: queue.id,
			userId: archived.userId,
			message: archived.message,
			positionTime: archived.positionTime,
			joinTime: archived.joinTime,
			priorityOrder: PriorityUtils.getMemberPriority(store, queue.id, jsMember),
			confirmedTime: BigInt(Date.now()), // so they aren't checked again right away
		});
		db.update(ARCHIVED_MEMBER_TABLE).set({ missed: null }).where(eq(ARCHIVED_MEMBER_TABLE.id, archived.id)).run();
		DisplayUtils.requestDisplayUpdate({ store, queueId: queue.id });

		const position = getPosition(store, queue, archived.userId);
		PersonLogUtils.addWithActor(store, archived.userId, `Was restored to number ${position} in ${queue.name}`);
		await MemberUtils.modifyMemberRoles(store, archived.userId, queue.roleInQueueId, "add").catch(() => null);
		// They were told they'd been removed, so tell them this too
		if (archived.missed) await tell(store, queue, jsMember, position);
		return { queue, jsMember, position };
	}

	function isRecent(member: DbArchivedMember) {
		return BigInt(Date.now()) - member.archivedTime < RECENT_MS;
	}

	function getPosition(store: Store, queue: DbQueue, userId: Snowflake) {
		return [...store.dbMembers().filter(member => member.queueId === queue.id).values()]
			.findIndex(member => member.userId === userId) + 1;
	}

	async function tell(store: Store, queue: DbQueue, jsMember: GuildMember, position: number) {
		await jsMember.send(
			`You've been put back in the ${bold(escapeMarkdown(queue.name))} queue in ${bold(escapeMarkdown(store.guild.name))}. You're number ${position}.`
		).catch(() => null); // they block DMs
	}
}
