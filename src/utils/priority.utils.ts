import { type GuildMember, Role } from "discord.js";
import { compact, min, uniq } from "lodash-es";

import { db } from "../db/db.ts";
import type { DbPrioritized, DbQueue, DbSchedule } from "../db/schema.ts";
import type { Store } from "../db/store.ts";
import type { ArrayOrCollection } from "../types/misc.types.ts";
import type { Mentionable } from "../types/parsing.types.ts";
import { DisplayUtils } from "./display.utils.ts";
import { filterDbObjectsOnJsMember, map } from "./misc.utils.ts";
import { DEFAULT_SCHEDULE_PRIORITY_ORDER } from "./schedule-priority.utils.ts";

export namespace PriorityUtils {
	export function insertPrioritized(store: Store, queues: ArrayOrCollection<bigint, DbQueue>, mentionables: Mentionable[], priorityOrder?: bigint, reason?: string) {
		const result = db.transaction(() => {
			const insertedPrioritized = compact(
				map(queues, queue =>
					mentionables.map(mentionable =>
						store.insertPrioritized({
							guildId: store.guild.id,
							queueId: queue.id,
							subjectId: mentionable.id,
							isRole: mentionable instanceof Role,
							priorityOrder,
							reason,
						})
					)
				)
			).flat(2);
			const updatedQueueIds = uniq(insertedPrioritized.map(prioritized => prioritized.queueId));

			return { insertedPrioritized, updatedQueueIds };
		});

		reEvaluatePrioritized(store, result.updatedQueueIds);

		return result;
	}

	export function updatePrioritized(store: Store, prioritizedIds: bigint[], update: Partial<DbPrioritized>) {
		const result = db.transaction(() => {
			const updatedPrioritized = compact(prioritizedIds.map(id => store.updatePrioritized({ id, ...update })));
			const updatedQueueIds = uniq(updatedPrioritized.map(prioritized => prioritized.queueId));
			return { updatedPrioritized, updatedQueueIds };
		});

		reEvaluatePrioritized(store, result.updatedQueueIds);

		return result;
	}

	export function deletePrioritized(store: Store, prioritizedIds: bigint[]) {
		const result = db.transaction(() => {
			const deletedPrioritized = compact(prioritizedIds.map(id => store.deletePrioritized({ id })));
			const updatedQueueIds = uniq(deletedPrioritized.map(prioritized => prioritized.queueId));
			return { deletedPrioritized, updatedQueueIds };
		});

		reEvaluatePrioritized(store, result.updatedQueueIds);

		return result;
	}

	// Scheduled operations are idempotent. An existing entry is not overwritten, and only
	// entries added by a schedule are removed, so priority set by an admin is never touched.
	export async function applyScheduledPriority(store: Store, queue: DbQueue, target: Pick<DbSchedule, "subjectId" | "isRole" | "priorityOrder">, add: boolean, reason?: string): Promise<boolean> {
		if (queue.guildId !== store.guild.id) throw new Error("Scheduled priority target does not belong to this server.");

		const changed = db.transaction(() => {
			const existing = store.dbPrioritized().find(entry => entry.queueId === queue.id && entry.subjectId === target.subjectId && entry.isRole === target.isRole);
			if (add) {
				if (existing) return false;
				const inserted = store.insertPrioritized({
					guildId: store.guild.id,
					queueId: queue.id,
					subjectId: target.subjectId,
					isRole: target.isRole,
					priorityOrder: target.priorityOrder ?? DEFAULT_SCHEDULE_PRIORITY_ORDER,
					reason,
					isScheduled: true,
				});
				if (!inserted) throw new Error("Could not insert the scheduled priority entry.");
				return true;
			}
			return existing?.isScheduled ? Boolean(store.deletePrioritized({ id: existing.id })) : false;
		});

		if (changed) await reEvaluatePrioritized(store, [queue.id]);
		return changed;
	}

	export function getMemberPriority(store: Store, queueId: bigint, jsMember: GuildMember): bigint | null {
		const prioritizedOfQueue = store.dbPrioritized().filter(prioritized => queueId === prioritized.queueId);
		const prioritizedOfMember = filterDbObjectsOnJsMember(prioritizedOfQueue, jsMember);
		return prioritizedOfMember.size ? min(prioritizedOfMember.map(prioritized => prioritized.priorityOrder)) : null;
	}

	async function reEvaluatePrioritized(store: Store, queueIds: bigint[]) {
		for (const queueId of queueIds) {
			const members = store.dbMembers().filter(member => member.queueId === queueId);
			for (const member of members.values()) {
				const jsMember = await store.jsMember(member.userId);
				if (!jsMember) continue;
				const priorityOrder = getMemberPriority(store, queueId, jsMember);
				store.updateMember({ id: member.id, priorityOrder });
			}
		}
		DisplayUtils.requestDisplaysUpdate({ store, queueIds });
	}
}