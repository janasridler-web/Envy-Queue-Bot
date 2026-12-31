import { min } from "lodash-es";

import { Queries } from "../db/queries.ts";
import type { DbQueue } from "../db/schema.ts";
import { Store } from "../db/store.ts";
import { ClientUtils } from "./client.utils.ts";
import { DisplayUtils } from "./display.utils.ts";

const MINUTE_MS = 60_000n;

/** The extra note on a display while too many people are waiting, or someone has been waiting too long. */
export namespace LongQueueUtils {
	export function isLong(store: Store, queue: DbQueue) {
		if (!queue.longQueueNote) return false;
		const members = store.dbMembers().filter(member => member.queueId === queue.id);
		if (queue.longQueueSize && members.size > queue.longQueueSize) return true;
		if (!queue.longQueueWaitMinutes || !members.size) return false;
		const earliest = min(members.map(member => member.joinTime));
		return BigInt(Date.now()) - earliest > queue.longQueueWaitMinutes * MINUTE_MS;
	}

	// What each queue's display says now
	const shown = new Map<bigint, boolean>();

	/** For drawing a display. Remembers the answer, so the timer below knows when it's out of date. */
	export function shouldShow(store: Store, queue: DbQueue) {
		const long = isLong(store, queue);
		shown.set(queue.id, long);
		return long;
	}

	/** Called on a timer, because a wait can pass the limit without anyone doing anything. */
	export async function updateDisplays() {
		for (const queue of Queries.selectAllQueues()) {
			if (!queue.longQueueWaitMinutes) {
				shown.delete(queue.id);
				continue;
			}
			const guild = await ClientUtils.getGuild(queue.guildId);
			if (!guild) continue;
			const store = new Store(guild);
			const long = isLong(store, queue);
			if (shown.get(queue.id) !== long) {
				shown.set(queue.id, long);
				DisplayUtils.requestDisplayUpdate({ store, queueId: queue.id });
			}
		}
	}
}
